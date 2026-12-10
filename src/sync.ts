import { mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { Database } from "bun:sqlite";
import type { RemoteSource, Config } from "./config";
import { expandPath } from "./config";
import { scanAndIngest } from "./ingest";
import { enqueueBackfill, refreshSessionDays, seedSessionDays, updatePendingSummarySettings, summarySettingsRevision, nextSummaryDue, runNextSummary, summaryQueueStatus } from "./summary-queue";
import { generateSummary, groupSessionsByDateAndProject, logicalDate, type SummaryGenerator } from "./summarize";

type Clock = {
  now(): number;
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(timer: unknown): void;
};

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export type SyncResult = {
  name: string;
  success: boolean;
  cachedPath?: string;
  error?: string;
};

/** Sanitize a remote source name into a safe directory name */
export function cacheDir(name: string): string {
  const sanitized = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return join(
    homedir(),
    ".config",
    "engineering-notebook",
    "remotes",
    sanitized || "unnamed"
  );
}

/** Build the rsync command for a remote source */
export function buildRsyncCommand(
  source: RemoteSource,
  destDir: string
): string[] {
  return [
    "rsync",
    "-az",
    "--delete",
    "-e",
    "ssh -o BatchMode=yes -o ConnectTimeout=10",
    `${source.host}:${source.path}/`,
    destDir + "/",
  ];
}

/** Sync a single remote source. Returns the local cache path on success. */
export async function syncRemoteSource(
  source: RemoteSource
): Promise<SyncResult> {
  try {
    const dest = cacheDir(source.name);
    mkdirSync(dest, { recursive: true });
    const proc = Bun.spawn(buildRsyncCommand(source, dest), {
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(30_000),
    });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (exitCode !== 0) return { name: source.name, success: false, error: stderr.trim() || `rsync exited with code ${exitCode}` };
    return { name: source.name, success: true, cachedPath: dest };
  } catch (err) {
    return { name: source.name, success: false, error: String(err) };
  }
}

/** Sync all enabled remote sources. Returns cache paths for successful syncs. */
export async function syncAllRemoteSources(
  sources: RemoteSource[],
  onProgress?: (result: SyncResult) => void
): Promise<{ cachedPaths: string[]; errors: string[] }> {
  const cachedPaths: string[] = [];
  const errors: string[] = [];

  for (const source of sources.filter((s) => s.enabled)) {
    const result = await syncRemoteSource(source);
    onProgress?.(result);
    if (result.success && result.cachedPath) {
      cachedPaths.push(result.cachedPath);
    } else {
      errors.push(`${source.name}: ${result.error}`);
    }
  }

  return { cachedPaths, errors };
}

/** Test SSH connectivity to a host. Returns null on success, error message on failure. */
export async function testConnection(host: string): Promise<string | null> {
  const proc = Bun.spawn(
    ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, "echo ok"],
    { stdout: "pipe", stderr: "pipe" }
  );
  const exitCode = await proc.exited;
  if (exitCode === 0) return null;
  const stderr = await new Response(proc.stderr).text();
  return stderr.trim() || `SSH connection failed (exit code ${exitCode})`;
}

// ──────────────────────────────────────────
// SyncManager — owns sync state and auto-sync timer
// ──────────────────────────────────────────

export type SummarizeStats = {
  summarized: number;
  skipped: number;
  errors: number;
};

export type SyncStatus = {
  inProgress: boolean;
  summarizeInProgress: boolean;
  lastRun: Date | null;
  lastResults: SyncResult[];
  lastIngestStats: { ingested: number; skipped: number; errors: number; updated: number } | null;
  lastSummarizeRun: Date | null;
  lastSummarizeStats: SummarizeStats | null;
  queuePending: number;
  queueFailed: number;
  summaryError: string | null;
};

export class SyncManager {
  private status: SyncStatus = {
    inProgress: false,
    summarizeInProgress: false,
    lastRun: null,
    lastResults: [],
    lastIngestStats: null,
    lastSummarizeRun: null,
    lastSummarizeStats: null,
    queuePending: 0,
    queueFailed: 0,
    summaryError: null,
  };
  private timer: ReturnType<typeof setInterval> | null = null;
  private summaryTimer: unknown | null = null;
  private scanPromise: Promise<void> | null = null;
  private workerPromise: Promise<void> | null = null;
  private config: Config;
  private db: Database;
  private clock: Clock;
  private summaryGenerator: SummaryGenerator = generateSummary;
  private remoteSync: typeof syncAllRemoteSources;

  constructor(
    config: Config,
    db: Database,
    clock: Clock = systemClock,
    summaryGenerator: SummaryGenerator = generateSummary,
    remoteSync: typeof syncAllRemoteSources = syncAllRemoteSources,
  ) {
    this.config = config;
    this.db = db;
    this.clock = clock;
    this.summaryGenerator = summaryGenerator;
    this.remoteSync = remoteSync;
    this.refreshQueueStatus();

  }
  getStatus(): SyncStatus {
    this.refreshQueueStatus();
    return { ...this.status };
  }

  private refreshQueueStatus(): void {
    const queue = summaryQueueStatus(this.db);
    this.status.queuePending = queue.pending;
    this.status.queueFailed = queue.failed;
    this.status.summaryError = queue.error;
  }

  /** Run one local+remote scan; overlapping requests join the active scan. */
  runSync(): Promise<void> {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this.performSync().finally(() => { this.scanPromise = null; });
    return this.scanPromise;
  }

  private async performSync(): Promise<void> {
    this.status.inProgress = true;
    try {
      const scan = (sources: string[]) => scanAndIngest(
        this.db,
        sources,
        this.config.exclude,
        ({ sessionId, added }) => {
          const now = this.clock.now();
          const activeDate = logicalDate(new Date(now).toISOString(), this.config.day_start_hour);
          refreshSessionDays(
            this.db, sessionId, this.config.day_start_hour, true, now, added ? activeDate : undefined,
            summarySettingsRevision(this.config),
          );
        },
      );
      const updateStats = (local: ReturnType<typeof scan>, remote?: ReturnType<typeof scan>) => {
        this.status.lastIngestStats = {
          ingested: local.added + (remote?.added ?? 0),
          updated: local.updated + (remote?.updated ?? 0),
          skipped: local.unchanged + (remote?.unchanged ?? 0),
          errors: local.errors.length + (remote?.errors.length ?? 0),
        };
      };
      const local = scan(this.config.sources.map(expandPath));
      updateStats(local);
      this.status.lastResults = [];
      this.status.lastRun = new Date();
      this.wakeSummaryWorker();

      const remoteSources = this.config.remote_sources?.filter(source => source.enabled) || [];
      if (remoteSources.length > 0) {
        let syncResult: { cachedPaths: string[]; errors: string[] };
        try {
          syncResult = await this.remoteSync(remoteSources, result => this.status.lastResults.push(result));
        } catch (err) {
          syncResult = { cachedPaths: [], errors: [String(err)] };
          this.status.lastResults.push(...remoteSources.map(source => ({
            name: source.name,
            success: false,
            error: String(err),
          })));
        }
        const remote = syncResult.cachedPaths.length ? scan(syncResult.cachedPaths) : undefined;
        updateStats(local, remote);
      }
      this.status.lastRun = new Date();
      this.wakeSummaryWorker();
    } finally {
      this.status.inProgress = false;
    }
  }

  startTimer(): void {
    this.stopTimer();
    const interval = this.config.auto_sync_interval;
    if (interval > 0) this.timer = setInterval(() => void this.runSync(), interval * 60 * 1000);
    seedSessionDays(this.db, this.config.day_start_hour);
    updatePendingSummarySettings(this.db, this.config, this.clock.now());
    this.wakeSummaryWorker();
    void this.runSync();
  }

  stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.clock.clearTimeout(this.summaryTimer);
    this.timer = null;
    this.summaryTimer = null;
  }

  private wakeSummaryWorker(): void {
    this.clock.clearTimeout(this.summaryTimer);
    this.summaryTimer = null;
    if (this.workerPromise) return;
    const due = nextSummaryDue(this.db);
    if (due === null) return;
    this.summaryTimer = this.clock.setTimeout(() => {
      this.summaryTimer = null;
      this.workerPromise = this.drainSummaryQueue().finally(() => {
        this.workerPromise = null;
        this.wakeSummaryWorker();
      });
    }, Math.max(0, due - this.clock.now()));
  }

  private async drainSummaryQueue(): Promise<void> {
    this.status.summarizeInProgress = true;
    let summarized = 0;
    let skipped = 0;
    const errors: string[] = [];
    try {
      while (true) {
        const dueJob = this.db.query(`SELECT project_id, date FROM summary_jobs
          WHERE paused = 0 AND processed_revision IS NOT desired_revision AND due_at_ms <= ?
          ORDER BY due_at_ms LIMIT 1`).get(this.clock.now()) as { project_id: string; date: string } | null;
        if (!dueJob || !await runNextSummary(this.db, this.config, () => this.clock.now(), this.summaryGenerator)) break;
        const outcome = this.db.query(`SELECT last_outcome FROM summary_jobs WHERE project_id = ? AND date = ?`)
          .get(dueJob.project_id, dueJob.date) as { last_outcome: string | null } | null;
        if (outcome?.last_outcome === "summarized") summarized++;
        if (outcome?.last_outcome === "skipped") skipped++;
        this.refreshQueueStatus();
      }
    } catch (err) {
      this.status.summaryError = String(err);
      errors.push(String(err));
    } finally {
      this.status.summarizeInProgress = false;
      this.status.lastSummarizeRun = new Date();
      this.status.lastSummarizeStats = { summarized, skipped, errors: errors.length };
      this.refreshQueueStatus();
    }
  }

  /** Queue all currently unsummarized groups as an explicit history backfill. */
  runSummarize(): void {
    enqueueBackfill(this.db, this.clock.now(), this.config.day_start_hour, this.config);
    this.wakeSummaryWorker();
  }

  retrySummaries(): void {
    this.db.prepare(`UPDATE summary_jobs SET paused = 0, attempts = 0, error = NULL, due_at_ms = ?
      WHERE error IS NOT NULL AND processed_revision IS NOT desired_revision`).run(this.clock.now());
    this.status.summaryError = null;
    this.wakeSummaryWorker();
  }

  async waitForWorker(): Promise<void> {
    await this.workerPromise;
  }

  async summarizeGroup(projectId: string, date: string): Promise<number | null> {
    const { groupSessionsByDateAndProject } = await import("./summarize");
    const groups = groupSessionsByDateAndProject(this.db, date, projectId, this.config.day_start_hour);
    if (!groups.length) return null;
    for (const sessionId of groups[0]!.sessionIds) {
      refreshSessionDays(this.db, sessionId, this.config.day_start_hour, true);
    }
    this.wakeSummaryWorker();
    return null;
  }

  updateConfig(config: Config): void {
    this.config = config;
    this.stopTimer();
    const interval = this.config.auto_sync_interval;
    if (interval > 0) this.timer = setInterval(() => void this.runSync(), interval * 60 * 1000);
    seedSessionDays(this.db, this.config.day_start_hour);
    updatePendingSummarySettings(this.db, this.config, this.clock.now());
    this.wakeSummaryWorker();
  }

  async waitForIdle(): Promise<void> {
    await this.scanPromise;
    await this.workerPromise;
  }
}
