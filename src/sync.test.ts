import { describe, test, expect, afterEach } from "bun:test";
import { cacheDir, buildRsyncCommand, SyncManager } from "./sync";
import { defaultConfig } from "./config";
import { initDb, closeDb } from "./db";
import { homedir } from "os";
import { join } from "path";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
describe("sync", () => {
  describe("cacheDir", () => {
    const base = join(homedir(), ".config", "engineering-notebook", "remotes");

    test("sanitizes name to safe directory", () => {
      expect(cacheDir("Work MacBook")).toBe(join(base, "work-macbook"));
    });

    test("handles spaces and special characters", () => {
      expect(cacheDir("My Remote!@#Server")).toBe(
        join(base, "my-remote-server")
      );
    });

    test("collapses multiple dashes", () => {
      expect(cacheDir("a---b")).toBe(join(base, "a-b"));
    });

    test("strips leading and trailing dashes", () => {
      expect(cacheDir("--name--")).toBe(join(base, "name"));
    });

    test("falls back to 'unnamed' for empty result", () => {
      expect(cacheDir("!!!")).toBe(join(base, "unnamed"));
    });
  });

  describe("buildRsyncCommand", () => {
    test("produces correct rsync invocation", () => {
      const source = {
        name: "Test",
        host: "jesse@macbook.local",
        path: "~/.claude/projects",
        enabled: true,
      };
      const cmd = buildRsyncCommand(source, "/tmp/cache");
      expect(cmd).toEqual([
        "rsync",
        "-az",
        "--delete",
        "-e",
        "ssh -o BatchMode=yes -o ConnectTimeout=10",
        "jesse@macbook.local:~/.claude/projects/",
        "/tmp/cache/",
      ]);
    });

    test("uses BatchMode and ConnectTimeout", () => {
      const source = {
        name: "X",
        host: "user@host",
        path: "/data",
        enabled: true,
      };
      const cmd = buildRsyncCommand(source, "/dest");
      const sshFlag = cmd[cmd.indexOf("-e") + 1];
      expect(sshFlag).toContain("BatchMode=yes");
      expect(sshFlag).toContain("ConnectTimeout=10");
    });
  });

describe("SyncManager local scanning", () => {
  let tempDir: string | undefined;

  afterEach(() => {
    closeDb();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  test("manual scan imports local sessions without configured remotes", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-sync-test-"));
    const source = join(tempDir, "sessions");
    mkdirSync(source);
    const timestamp = new Date().toISOString();
    writeFileSync(join(source, "s.jsonl"), [
      { type: "user", sessionId: "s", cwd: "/work/project", timestamp, message: { role: "user", content: "Fix bug" } },
      { type: "assistant", sessionId: "s", cwd: "/work/project", timestamp, message: { role: "assistant", content: "Done" } },
    ].map(row => JSON.stringify(row)).join("\n"));
    const db = initDb(join(tempDir, "notebook.db"));
    const config = { ...defaultConfig(), sources: [source], remote_sources: [], auto_sync_interval: 0 };
    const manager = new SyncManager(config, db);
    await manager.runSync();
    expect(db.query("SELECT id FROM sessions").get()).toEqual({ id: "s" });
    expect(manager.getStatus().lastIngestStats?.ingested).toBe(1);
    expect(db.query("SELECT count(*) AS count FROM summary_jobs").get()).toEqual({ count: 1 });
  });

  test("does not queue a newly discovered historical session automatically", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-history-test-"));
    const source = join(tempDir, "sessions");
    mkdirSync(source);
    const timestamp = "2020-01-02T10:00:00Z";
    writeFileSync(join(source, "archive-session.jsonl"), [
      { type: "user", sessionId: "archive-session", cwd: "/work/archive", timestamp, message: { role: "user", content: "Fix old bug" } },
      { type: "assistant", sessionId: "archive-session", cwd: "/work/archive", timestamp, message: { role: "assistant", content: "Fixed it" } },
    ].map(row => JSON.stringify(row)).join("\n"));
    const db = initDb(join(tempDir, "notebook.db"));
    const config = { ...defaultConfig(), sources: [source], remote_sources: [], auto_sync_interval: 0 };
    const manager = new SyncManager(config, db);
    await manager.runSync();
    expect(db.query("SELECT count(*) AS n FROM session_day_contributions").get()).toEqual({ n: 1 });
    expect(db.query("SELECT count(*) AS n FROM summary_jobs").get()).toEqual({ n: 0 });
  });

  test("local ingest completes before a remote sync failure", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-remote-failure-test-"));
    const source = join(tempDir, "sessions");
    mkdirSync(source);
    const timestamp = "2020-01-02T10:00:00Z";
    writeFileSync(join(source, "remote-session.jsonl"), [
      { type: "user", sessionId: "remote-session", cwd: "/work/local", timestamp, message: { role: "user", content: "Local survives" } },
      { type: "assistant", sessionId: "remote-session", cwd: "/work/local", timestamp, message: { role: "assistant", content: "Imported" } },
    ].map(row => JSON.stringify(row)).join("\n"));
    const db = initDb(join(tempDir, "notebook.db"));
    const config = {
      ...defaultConfig(),
      sources: [source],
      remote_sources: [{ name: "offline", host: "offline", path: "/sessions", enabled: true }],
      auto_sync_interval: 0,
    };
    const { promise: remoteStarted, resolve: notifyRemoteStarted } = Promise.withResolvers<void>();
    const { promise: remoteResult, reject: rejectRemote } = Promise.withResolvers<never>();
    const manager = new SyncManager(config, db, undefined, undefined, async () => {
      notifyRemoteStarted();
      return await remoteResult;
    });
    const scanning = manager.runSync();
    await remoteStarted;
    expect(db.query("SELECT id FROM sessions").get()).toEqual({ id: "remote-session" });
    rejectRemote(new Error("remote unavailable"));
    await scanning;
    expect(manager.getStatus().lastResults).toEqual([
      { name: "offline", success: false, error: "Error: remote unavailable" },
    ]);
  });

  test("publishes after one scan when auto-sync is disabled", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-worker-test-"));
    const source = join(tempDir, "sessions");
    mkdirSync(source);
    const timestamp = new Date().toISOString();
    writeFileSync(join(source, "s.jsonl"), [
      { type: "user", sessionId: "s", cwd: "/work/project", timestamp, message: { role: "user", content: "Fix bug" } },
      { type: "assistant", sessionId: "s", cwd: "/work/project", timestamp, message: { role: "assistant", content: "Done" } },
    ].map(row => JSON.stringify(row)).join("\n"));
      const db = initDb(join(tempDir, "notebook.db"));
      const config = { ...defaultConfig(), sources: [source], remote_sources: [], auto_sync_interval: 0 };
      let now = Date.now();
      const scheduled = new Map<number, { due: number; callback: () => void }>();
      let id = 0;
      const clock = {
        now: () => now,
        setTimeout: (callback: () => void, delay: number) => {
          const timerId = ++id;
          scheduled.set(timerId, { due: now + delay, callback });
          return timerId;
        },
        clearTimeout: (timerId: unknown) => { scheduled.delete(timerId as number); },
        advance: (milliseconds: number) => {
          const target = now + milliseconds;
          while (true) {
            const next = [...scheduled.entries()].sort((a, b) => a[1].due - b[1].due)[0];
            if (!next || next[1].due > target) break;
            scheduled.delete(next[0]);
            now = next[1].due;
            next[1].callback();
          }
          now = target;
        },
      };
      let attempts = 0;
      const manager = new SyncManager(config, db, clock, async () => {
        if (++attempts === 1) throw new Error("transient provider failure");
        return {
          result: { skipped: false, headline: "Fixed bug", summary: "Fixed it.", topics: ["bug"], openQuestions: [] },
          model: "test-model",
        };
      });
      manager.startTimer();
      await manager.runSync();
      expect(db.query("SELECT headline FROM journal_entries").get()).toBeNull();
      clock.advance(60_000);
      await manager.waitForWorker();
      expect(db.query("SELECT headline FROM journal_entries").get()).toBeNull();
      clock.advance(60_000);
      await manager.waitForWorker();
      expect(db.query("SELECT headline FROM journal_entries").get()).toEqual({ headline: "Fixed bug" });
      expect(manager.getStatus().lastSummarizeStats).toEqual({ summarized: 1, skipped: 0, errors: 0 });
      manager.stopTimer();
  });

  test("Retry Failed Summaries leaves healthy debounced jobs untouched", () => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-retry-test-"));
    const db = initDb(join(tempDir, "notebook.db"));
    db.exec(`
      INSERT INTO projects (id, path, display_name, session_count) VALUES ('p', '/p', 'P', 0);
      INSERT INTO summary_jobs (project_id, date, desired_revision, due_at_ms)
      VALUES ('p', '2020-01-01', 'healthy', 60000), ('p', '2020-01-02', 'failed', 120000);
      UPDATE summary_jobs SET attempts = 2, error = 'temporary outage'
      WHERE date = '2020-01-02';
    `);
    const manager = new SyncManager(
      { ...defaultConfig(), sources: [], remote_sources: [], auto_sync_interval: 0 },
      db,
      { now: () => 50_000, setTimeout: () => 1, clearTimeout: () => {} },
    );
    manager.retrySummaries();
    expect(db.query("SELECT date, due_at_ms, error FROM summary_jobs ORDER BY date").all()).toEqual([
      { date: "2020-01-01", due_at_ms: 60_000, error: null },
      { date: "2020-01-02", due_at_ms: 50_000, error: null },
    ]);
    manager.stopTimer();
  });
});
});
