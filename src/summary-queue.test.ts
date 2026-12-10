import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { closeDb, initDb } from "./db";
import { defaultSummaryConfig } from "./config";
import * as queue from "./summary-queue";

const { refreshSessionDays, enqueueBackfill, runNextSummary, seedSessionDays, updatePendingSummarySettings, summarySettingsRevision } = queue;

describe("summary queue revisions", () => {
  let tempDir: string;
  let db: ReturnType<typeof initDb>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-queue-test-"));
    db = initDb(join(tempDir, "notebook.db"));
    db.exec(`
      INSERT INTO projects (id, path, display_name, session_count) VALUES ('p', '/work/p', 'P', 1);
      INSERT INTO sessions (id, project_id, project_path, source_path, started_at, message_count, ingested_at)
      VALUES ('s', 'p', '/work/p', '/tmp/s', '2026-12-09T10:00:00Z', 1, datetime('now'));
      INSERT INTO conversations (session_id, conversation_markdown, extracted_at)
      VALUES ('s', '**User (2026-12-09 10:00):** Before\n**Pi (2026-12-09 10:01):** Work.', datetime('now'));
    `);
  });

  afterEach(() => {
    closeDb();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("migration seeds existing inputs without silently backfilling history", () => {
    expect(refreshSessionDays).toBeFunction();
    expect(enqueueBackfill).toBeFunction();
    refreshSessionDays(db, "s", 5, false);
    expect(db.query("SELECT count(*) AS n FROM summary_jobs").get()).toEqual({ n: 0 });
    expect(enqueueBackfill(db, Date.parse("2026-12-11T12:00:00Z"), 5)).toBe(1);
    expect(db.query("SELECT count(*) AS n FROM summary_jobs").get()).toEqual({ n: 1 });
  });

  test("history backfill excludes the current logical day", () => {
    db.query("UPDATE sessions SET started_at = ? WHERE id = ?").run("2026-12-10T10:00:00Z", "s");
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-10 10:00):** Current work\\n**Pi (2026-12-10 10:01):** Still active.", "s",
    );
    expect(enqueueBackfill(db, Date.parse("2026-12-10T12:00:00Z"), 5)).toBe(0);
    expect(db.query("SELECT count(*) AS n FROM summary_jobs").get()).toEqual({ n: 0 });
  });

  test("removing yesterday does not queue an unchanged contribution from today", () => {
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-09 23:00):** Yesterday\n**Pi (2026-12-10 10:00):** Today.", "s",
    );
    refreshSessionDays(db, "s", 5, false);
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**Pi (2026-12-10 10:00):** Today.", "s",
    );
    refreshSessionDays(db, "s", 5, true);
    expect(db.query("SELECT date FROM session_day_contributions").all()).toEqual([{ date: "2026-12-10" }]);
    expect(db.query("SELECT count(*) AS n FROM summary_jobs").get()).toEqual({ n: 0 });
  });

  test("revisions change only when the logical-day transcript changes", () => {
    refreshSessionDays(db, "s", 5, true);
    const first = db.query("SELECT desired_revision FROM summary_jobs").get() as { desired_revision: string };
    refreshSessionDays(db, "s", 5, true);
    const same = db.query("SELECT desired_revision FROM summary_jobs").get() as { desired_revision: string };
    expect(same.desired_revision).toBe(first.desired_revision);
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-09 10:00):** After\n**Pi (2026-12-09 10:01):** Changed.", "s",
    );
    refreshSessionDays(db, "s", 5, true);
    const changed = db.query("SELECT desired_revision FROM summary_jobs").get() as { desired_revision: string };
    expect(changed.desired_revision).not.toBe(first.desired_revision);
  });

  test("branch changes remove stale day contributions", () => {
    refreshSessionDays(db, "s", 5, true);
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-10 10:00):** Next day\\n**Pi (2026-12-10 10:01):** New branch.", "s",
    );
    refreshSessionDays(db, "s", 5, true);
    expect(db.query("SELECT date FROM session_day_contributions").all()).toEqual([{ date: "2026-12-10" }]);
    expect(db.query("SELECT date FROM journal_entries").all()).toEqual([]);
  });

  test("obsolete in-flight output cannot overwrite a newer transcript revision", async () => {
    refreshSessionDays(db, "s", 5, true);
    const { promise, resolve } = Promise.withResolvers<void>();
    const stale = runNextSummary(db, defaultSummaryConfig, Date.now() + 60_000, async () => {
      await promise;
      return {
        result: { skipped: false, headline: "Stale result", summary: "Old transcript", topics: [], openQuestions: [] },
        model: "test",
      };
    });
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-09 10:00):** New revision\\n**Pi (2026-12-09 10:01):** Changed.", "s",
    );
    refreshSessionDays(db, "s", 5, true);
    resolve();
    await stale;
    expect(db.query("SELECT headline FROM journal_entries").all()).toEqual([]);
    expect(db.query("SELECT processed_revision FROM summary_jobs").get()).toEqual({ processed_revision: null });
  });

  test("startup seeds an existing archive without queuing summaries", () => {
    expect(seedSessionDays).toBeFunction();
    seedSessionDays(db, 5);
    expect(db.query("SELECT session_id, date FROM session_day_contributions").all()).toEqual([
      { session_id: "s", date: "2026-12-09" },
    ]);
    expect(db.query("SELECT count(*) AS n FROM summary_jobs").get()).toEqual({ n: 0 });
  });

  test("persists whether provider output summarized or skipped", async () => {
    refreshSessionDays(db, "s", 5, true, 0);
    await runNextSummary(db, defaultSummaryConfig, 60_000, async () => ({
      result: { skipped: true, skipReason: "No substantive work" },
      model: "test",
    }));
    expect(db.query("SELECT last_outcome FROM summary_jobs").get()).toEqual({ last_outcome: "skipped" });
  });

  test("Codex login guidance does not pause transient failures or shorten retry backoff", async () => {
    refreshSessionDays(db, "s", 5, true, 0);
    let now = 60_000;
    await runNextSummary(db, defaultSummaryConfig, () => now, async () => {
      now = 120_000;
      throw new Error("Codex exited with code 1. Check `codex login status` and your summary model settings.");
    });
    expect(db.query("SELECT attempts, paused, due_at_ms FROM summary_jobs").get()).toEqual({
      attempts: 1, paused: 0, due_at_ms: 180_000,
    });
  });

  test("day-boundary reindex preserves pending jobs whose group date remains the same", () => {
    seedSessionDays(db, 5);
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-09 10:00):** Changed\\n**Pi (2026-12-09 10:01):** Pending.", "s",
    );
    refreshSessionDays(db, "s", 5, true, 0);
    const before = db.query("SELECT project_id, date, due_at_ms, desired_revision FROM summary_jobs").get();
    expect(before).not.toBeNull();
    seedSessionDays(db, 6);
    expect(db.query("SELECT project_id, date, due_at_ms, desired_revision FROM summary_jobs").get()).toEqual(before);
});

  test("backfill uses the configured logical-day boundary", () => {
    db.query("UPDATE sessions SET started_at = ? WHERE id = ?").run("2026-12-10T04:00:00Z", "s");
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-10 04:00):** Current day work\n**Pi (2026-12-10 04:30):** Still active.", "s",
    );
    expect(enqueueBackfill(db, Date.parse("2026-12-10T12:00:00Z"), 3)).toBe(0);
  });

  test("summary settings changes prevent stale in-flight publication without backfilling", async () => {
    refreshSessionDays(db, "s", 5, true, 0);
    const { promise, resolve } = Promise.withResolvers<void>();
    const changed = { ...defaultSummaryConfig, summary_model: "new-model" };
    const running = runNextSummary(db, defaultSummaryConfig, 60_000, async () => {
      await promise;
      return {
        result: { skipped: false, headline: "Old settings", summary: "Old output", topics: [], openQuestions: [] },
        model: "old-model",
      };
    });
    updatePendingSummarySettings(db, changed, 70_000);
    resolve();
    await running;
    expect(db.query("SELECT headline FROM journal_entries").all()).toEqual([]);
    expect(db.query("SELECT summary_settings_revision, due_at_ms FROM summary_jobs").get()).toEqual({
      summary_settings_revision: summarySettingsRevision(changed),
      due_at_ms: 130_000,
    });
  });

  test("day-boundary changes move pending work to the reindexed logical day", () => {
    db.query("UPDATE sessions SET started_at = ? WHERE id = ?").run("2026-12-10T04:00:00Z", "s");
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-10 04:00):** Before boundary\n**Pi (2026-12-10 04:01):** Existing.", "s",
    );
    seedSessionDays(db, 5);
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-10 04:00):** Before boundary\n**Pi (2026-12-10 04:01):** Changed.", "s",
    );
    refreshSessionDays(db, "s", 5, true, 0);
    const oldJob = db.query("SELECT due_at_ms FROM summary_jobs WHERE date = '2026-12-09'").get() as { due_at_ms: number } | null;
    expect(oldJob).not.toBeNull();
    seedSessionDays(db, 3);
    expect(db.query("SELECT date, due_at_ms FROM summary_jobs").all()).toEqual([
      { date: "2026-12-10", due_at_ms: oldJob!.due_at_ms },
    ]);
  });

  test("reindexing a multiday session restores only days that were pending", () => {
    db.query("UPDATE sessions SET started_at = ? WHERE id = ?").run("2026-12-09T10:00:00Z", "s");
    db.query("UPDATE conversations SET conversation_markdown = ? WHERE session_id = ?").run(
      "**User (2026-12-09 10:00):** Archived day\n**User (2026-12-10 10:00):** Active day.", "s",
    );
    seedSessionDays(db, 5);
    db.prepare(`INSERT INTO summary_jobs (project_id, date, desired_revision, due_at_ms)
      VALUES ('p', '2026-12-10', 'pending-today', 60000)`).run();
    seedSessionDays(db, 6);
    expect(db.query("SELECT date FROM summary_jobs").all()).toEqual([{ date: "2026-12-10" }]);
  });
});
