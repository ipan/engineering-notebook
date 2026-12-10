import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { defaultSummaryConfig, type SummaryConfig } from "./config";
import { generateSummary, groupSessionsByDateAndProject, logicalDate, splitConversationByDay, SummaryProviderError, upsertJournalEntry, type SummaryGenerator, type SessionGroup } from "./summarize";

const DEBOUNCE_MS = 60_000;

type SessionRow = { id: string; project_id: string; started_at: string; is_subagent: number; message_count: number; conversation_markdown: string };
type ContributionRow = { session_id: string; conversation: string };

function revision(rows: ContributionRow[]): string {
  const hash = createHash("sha256");
  for (const row of rows) hash.update(row.session_id).update("\0").update(row.conversation).update("\0");
  return hash.digest("hex");
}

export function summarySettingsRevision(config: SummaryConfig): string {
  return createHash("sha256").update(JSON.stringify([
    config.summary_provider,
    config.summary_model.trim(),
    config.summary_reasoning_effort,
    config.summary_instructions.trim(),
  ])).digest("hex");
}

function contributionsFor(session: SessionRow, dayStartHour: number): Map<string, string> {
  const chunks = splitConversationByDay(session.conversation_markdown, dayStartHour);
  if (chunks) return chunks;
  return new Map([[logicalDate(session.started_at, dayStartHour), session.conversation_markdown]]);
}

/** Seed unchanged databases on startup without scheduling historical provider work. */
export function seedSessionDays(db: Database, dayStartHour: number): void {
  const state = db.query("SELECT value FROM app_state WHERE key = 'day_start_hour'").get() as { value: string } | null;
  const count = db.query("SELECT count(*) AS count FROM session_day_contributions").get() as { count: number };
  if (state?.value === String(dayStartHour) && count.count > 0) return;

  const pending = db.query(`SELECT project_id, date, due_at_ms, attempts, error, paused, summary_settings_revision
    FROM summary_jobs WHERE processed_revision IS NOT desired_revision`).all() as Array<{
      project_id: string; date: string; due_at_ms: number; attempts: number; error: string | null;
      paused: number; summary_settings_revision: string | null;
    }>;
  const pendingSessions = pending.map(job => ({
    ...job,
    contributions: db.query(`SELECT session_id, conversation FROM session_day_contributions
      WHERE project_id = ? AND date = ? ORDER BY session_id`).all(job.project_id, job.date) as ContributionRow[],
  }));

  db.transaction(() => {
    db.exec("DELETE FROM session_day_contributions; DELETE FROM summary_jobs;");
    const sessions = db.query(`SELECT s.id, s.project_id, s.started_at, s.is_subagent, s.message_count, c.conversation_markdown
      FROM sessions s JOIN conversations c ON c.session_id = s.id ORDER BY s.started_at`).all() as SessionRow[];
    const insertContribution = db.prepare(`INSERT INTO session_day_contributions (session_id, project_id, date, conversation)
      VALUES (?, ?, ?, ?)`);
    for (const session of sessions) {
      if (session.is_subagent || session.message_count === 0) continue;
      for (const [date, conversation] of contributionsFor(session, dayStartHour)) {
        insertContribution.run(session.id, session.project_id, date, conversation);
      }
    }

    const restored = new Map<string, {
      projectId: string; date: string; dueAt: number; attempts: number; error: string | null;
      paused: number; settingsRevision: string | null;
    }>();
    for (const job of pendingSessions) {
      for (const contribution of job.contributions) {
        const session = db.query(`SELECT project_id, started_at FROM sessions WHERE id = ?`)
          .get(contribution.session_id) as { project_id: string; started_at: string } | null;
        if (!session) continue;
        const chunks = splitConversationByDay(contribution.conversation, dayStartHour);
        const dates = chunks ? [...chunks.keys()] : [logicalDate(session.started_at, dayStartHour)];
        for (const date of dates) {
          const key = `${session.project_id}\0${date}`;
          const previous = restored.get(key);
          restored.set(key, {
            projectId: session.project_id,
            date,
            dueAt: previous ? Math.min(previous.dueAt, job.due_at_ms) : job.due_at_ms,
            attempts: Math.max(previous?.attempts ?? 0, job.attempts),
            error: previous?.error ?? job.error,
            paused: (previous?.paused ?? 0) || job.paused ? 1 : 0,
            settingsRevision: previous?.settingsRevision ?? job.summary_settings_revision,
          });
        }
      }
    }

    const restoreJob = db.prepare(`INSERT INTO summary_jobs
      (project_id, date, desired_revision, processed_revision, due_at_ms, attempts, error, paused, summary_settings_revision)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`);
    for (const job of restored.values()) {
      const rows = db.query(`SELECT session_id, conversation FROM session_day_contributions
        WHERE project_id = ? AND date = ? ORDER BY session_id`).all(job.projectId, job.date) as ContributionRow[];
      if (rows.length > 0) {
        restoreJob.run(
          job.projectId, job.date, revision(rows), job.dueAt, job.attempts, job.error, job.paused, job.settingsRevision,
        );
      }
    }

    db.prepare(`INSERT INTO app_state (key, value) VALUES ('day_start_hour', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(dayStartHour));
  })();
}

function recomputeGroup(
  db: Database,
  projectId: string,
  date: string,
  enqueue: boolean,
  now: number,
  settingsRevision: string,
): void {
  const rows = db.query(`SELECT session_id, conversation FROM session_day_contributions
    WHERE project_id = ? AND date = ? ORDER BY session_id`).all(projectId, date) as ContributionRow[];
  if (rows.length === 0) {
    db.prepare("DELETE FROM summary_jobs WHERE project_id = ? AND date = ?").run(projectId, date);
    db.prepare("DELETE FROM journal_entries WHERE project_id = ? AND date = ?").run(projectId, date);
    return;
  }

  const nextRevision = revision(rows);
  const existing = db.query(`SELECT desired_revision, processed_revision, summary_settings_revision
    FROM summary_jobs WHERE project_id = ? AND date = ?`).get(projectId, date) as {
      desired_revision: string; processed_revision: string | null; summary_settings_revision: string | null;
    } | null;
  const unchanged = existing?.desired_revision === nextRevision &&
    existing.summary_settings_revision === settingsRevision;
  if (unchanged) return;

  if (!enqueue) {
    if (existing && existing.processed_revision !== existing.desired_revision) {
      db.prepare(`UPDATE summary_jobs SET desired_revision = ?, summary_settings_revision = ?,
        due_at_ms = ?, attempts = 0, error = NULL, paused = 0, last_outcome = NULL
        WHERE project_id = ? AND date = ?`)
        .run(nextRevision, settingsRevision, now + DEBOUNCE_MS, projectId, date);
    }
    return;
  }

  db.prepare(`INSERT INTO summary_jobs
    (project_id, date, desired_revision, processed_revision, due_at_ms, attempts, error, paused, summary_settings_revision)
    VALUES (?, ?, ?, NULL, ?, 0, NULL, 0, ?)
    ON CONFLICT(project_id, date) DO UPDATE SET desired_revision = excluded.desired_revision,
      summary_settings_revision = excluded.summary_settings_revision, due_at_ms = excluded.due_at_ms,
      attempts = 0, error = NULL, paused = 0, last_outcome = NULL`)
    .run(projectId, date, nextRevision, now + DEBOUNCE_MS, settingsRevision);
}

/** Refresh a session's persisted day contributions and enqueue only changed days. */
export function refreshSessionDays(
  db: Database, sessionId: string, dayStartHour: number, enqueue: boolean, now = Date.now(),
  onlyDate?: string, settingsRevision = summarySettingsRevision(defaultSummaryConfig),
): void {
  db.transaction(() => {
    const previous = db.query(`SELECT project_id, date, conversation FROM session_day_contributions WHERE session_id = ?`)
      .all(sessionId) as Array<{ project_id: string; date: string; conversation: string }>;
    const session = db.query(`SELECT s.id, s.project_id, s.started_at, s.is_subagent, s.message_count, c.conversation_markdown
      FROM sessions s JOIN conversations c ON c.session_id = s.id WHERE s.id = ?`).get(sessionId) as SessionRow | null;
    db.prepare("DELETE FROM session_day_contributions WHERE session_id = ?").run(sessionId);
    const previousByKey = new Map(previous.map(row => [`${row.project_id}\0${row.date}`, row.conversation]));

    const currentByKey = new Map<string, string>();
    if (session && !session.is_subagent && session.message_count > 0) {
      for (const [date, conversation] of contributionsFor(session, dayStartHour)) {
        db.prepare(`INSERT INTO session_day_contributions (session_id, project_id, date, conversation) VALUES (?, ?, ?, ?)`)
          .run(sessionId, session.project_id, date, conversation);
        currentByKey.set(`${session.project_id}\0${date}`, conversation);
      }
    }

    for (const key of new Set([...previousByKey.keys(), ...currentByKey.keys()])) {
      if (previousByKey.get(key) === currentByKey.get(key)) continue;
      const separator = key.indexOf("\0");
      const date = key.slice(separator + 1);
      recomputeGroup(
        db, key.slice(0, separator), date, enqueue && (!onlyDate || date === onlyDate), now, settingsRevision,
      );
    }
  })();
}

/** Explicitly queue existing groups not covered by a current journal entry. */
export function enqueueBackfill(
  db: Database,
  now = Date.now(),
  dayStartHour = 5,
  config: SummaryConfig = defaultSummaryConfig,
): number {
  const activeDate = logicalDate(new Date(now).toISOString(), dayStartHour);
  const groups = groupSessionsByDateAndProject(db, undefined, undefined, dayStartHour);
  let queued = 0;
  for (const group of groups) {
    if (group.date === activeDate) continue;
    db.transaction(() => {
      for (let i = 0; i < group.sessionIds.length; i++) {
        const id = group.sessionIds[i]!;
        db.prepare(`INSERT OR IGNORE INTO session_day_contributions (session_id, project_id, date, conversation)
          VALUES (?, ?, ?, ?)`)
          .run(id, group.projectId, group.date, group.conversations[i]!);
      }
      const existing = db.query(`SELECT session_ids FROM journal_entries WHERE project_id = ? AND date = ?`)
        .get(group.projectId, group.date) as { session_ids: string } | null;
      const covered = existing ? new Set<string>(JSON.parse(existing.session_ids)) : new Set<string>();
      const current = group.sessionIds.every(id => covered.has(id));
      if (current) return;
      recomputeGroup(db, group.projectId, group.date, true, now, summarySettingsRevision(config));
      queued++;
    })();
  }
  return queued;
}

export function updatePendingSummarySettings(db: Database, config: SummaryConfig, now = Date.now()): void {
  const settingsRevision = summarySettingsRevision(config);
  db.prepare(`UPDATE summary_jobs SET summary_settings_revision = ?, due_at_ms = ?,
    attempts = 0, error = NULL, paused = 0, last_outcome = NULL
    WHERE processed_revision IS NOT desired_revision AND summary_settings_revision IS NOT ?`)
    .run(settingsRevision, now + DEBOUNCE_MS, settingsRevision);
}

export function nextSummaryDue(db: Database): number | null {
  const row = db.query(`SELECT MIN(due_at_ms) AS due FROM summary_jobs
    WHERE paused = 0 AND processed_revision IS NOT desired_revision`).get() as { due: number | null };
  return row.due;
}

export function summaryQueueStatus(db: Database): { pending: number; failed: number; nextDue: number | null; error: string | null } {
  const row = db.query(`SELECT
    SUM(CASE WHEN processed_revision IS NOT desired_revision THEN 1 ELSE 0 END) AS pending,
    SUM(CASE WHEN paused = 1 THEN 1 ELSE 0 END) AS failed,
    MAX(error) AS error
    FROM summary_jobs`).get() as { pending: number | null; failed: number | null; error: string | null };
  return { pending: row.pending ?? 0, failed: row.failed ?? 0, nextDue: nextSummaryDue(db), error: row.error };
}

/** Run one due job, publishing only if its transcript revision stayed current. */
export async function runNextSummary(
  db: Database, config: SummaryConfig, now: number | (() => number) = Date.now, generate: SummaryGenerator = generateSummary,
): Promise<boolean> {
  const currentTime = typeof now === "function" ? now : () => now;
  const job = db.query(`SELECT project_id, date, desired_revision, attempts, summary_settings_revision FROM summary_jobs
    WHERE paused = 0 AND processed_revision IS NOT desired_revision AND due_at_ms <= ?
    ORDER BY due_at_ms LIMIT 1`).get(currentTime()) as {
      project_id: string; date: string; desired_revision: string; attempts: number; summary_settings_revision: string | null;
    } | null;
  if (!job) return false;
  const requestedSettingsRevision = summarySettingsRevision(config);
  if (job.summary_settings_revision !== requestedSettingsRevision) {
    db.prepare(`UPDATE summary_jobs SET summary_settings_revision = ?, due_at_ms = ?,
      attempts = 0, error = NULL, paused = 0, last_outcome = NULL
      WHERE project_id = ? AND date = ? AND desired_revision = ?`)
      .run(requestedSettingsRevision, currentTime() + DEBOUNCE_MS, job.project_id, job.date, job.desired_revision);
    return true;
  }

  const rows = db.query(`SELECT session_id, conversation FROM session_day_contributions
    WHERE project_id = ? AND date = ? ORDER BY session_id`).all(job.project_id, job.date) as ContributionRow[];
  if (rows.length === 0) {
    db.prepare("DELETE FROM summary_jobs WHERE project_id = ? AND date = ?").run(job.project_id, job.date);
    return true;
  }
  const project = db.query("SELECT display_name FROM projects WHERE id = ?").get(job.project_id) as { display_name: string } | null;
  const group: SessionGroup = {
    date: job.date,
    projectId: job.project_id,
    projectName: project?.display_name || job.project_id,
    sessionIds: rows.map(row => row.session_id),
    conversations: rows.map(row => row.conversation),
  };

  try {
    const { result, model } = await generate(group, config);
    db.transaction(() => {
      const current = db.query(`SELECT desired_revision, summary_settings_revision FROM summary_jobs WHERE project_id = ? AND date = ?`)
        .get(job.project_id, job.date) as { desired_revision: string; summary_settings_revision: string | null } | null;
      if (!current || current.desired_revision !== job.desired_revision ||
          current.summary_settings_revision !== job.summary_settings_revision ||
          job.summary_settings_revision !== requestedSettingsRevision) return;
      upsertJournalEntry(db, group, result, model);
      db.prepare(`UPDATE summary_jobs SET processed_revision = desired_revision, due_at_ms = ?,
        attempts = 0, error = NULL, paused = 0, last_outcome = ? WHERE project_id = ? AND date = ?`)
        .run(Number.MAX_SAFE_INTEGER, result.skipped ? "skipped" : "summarized", job.project_id, job.date);
    })();
  } catch (err) {
    const message = String(err);
    const permanent = err instanceof SummaryProviderError
      ? err.permanent
      : /not logged in|not authenticated|authentication required|unauthorized|invalid credentials|CLI is not on PATH/i.test(message);
    const attempts = job.attempts + 1;
    const delay = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(attempts - 1, 6));
    db.prepare(`UPDATE summary_jobs SET attempts = ?, error = ?, paused = ? , due_at_ms = ?
      WHERE project_id = ? AND date = ? AND desired_revision = ? AND summary_settings_revision IS ?`)
      .run(attempts, message, permanent ? 1 : 0, currentTime() + delay,
        job.project_id, job.date, job.desired_revision, job.summary_settings_revision);
  }
  return true;
}
