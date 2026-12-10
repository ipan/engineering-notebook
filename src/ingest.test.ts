import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as ingestion from "./ingest";
const { scanSources, ingestSessions } = ingestion;
import { initDb, closeDb } from "./db";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, copyFileSync, symlinkSync } from "fs";
import { join, relative } from "path";
import { tmpdir } from "os";
import { renderSessionDetail } from "./web/views/session";
import { groupSessionsByDateAndProject } from "./summarize";
import { parseSession } from "./parser";
import { refreshSessionDays } from "./summary-queue";


describe("scanSources", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-ingest-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("finds .jsonl files in project directories", () => {
    const projectDir = join(tempDir, "-Users-test-project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "session-1.jsonl"), "{}");
    writeFileSync(join(projectDir, "session-2.jsonl"), "{}");
    writeFileSync(join(projectDir, "memory"), "{}");

    const files = scanSources([tempDir], []);
    expect(files.length).toBe(2);
  });

  test("excludes matching patterns", () => {
    const included = join(tempDir, "-Users-test-myapp");
    const excluded = join(tempDir, "-private-tmp");
    mkdirSync(included, { recursive: true });
    mkdirSync(excluded, { recursive: true });
    writeFileSync(join(included, "s1.jsonl"), "{}");
    writeFileSync(join(excluded, "s2.jsonl"), "{}");

    const files = scanSources([tempDir], ["-private-tmp*"]);
    expect(files.length).toBe(1);
    expect(files[0]).toContain("myapp");
  });

  test("finds .jsonl files in nested directories", () => {
    const nested = join(tempDir, "2026", "02", "24");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "rollout-1.jsonl"), "{}");

    const files = scanSources([tempDir], []);
    expect(files.length).toBe(1);
    expect(files[0]).toContain("rollout-1.jsonl");
  });

  test("does not follow directory symlinks while scanning", () => {
    const source = join(tempDir, "source");
    const external = join(tempDir, "external");
    mkdirSync(source);
    mkdirSync(external);
    const linkedFile = join(external, "hidden.jsonl");
    writeFileSync(linkedFile, "{}");
    const localFile = join(source, "local.jsonl");
    writeFileSync(localFile, "{}");
    symlinkSync(external, join(source, "linked"), "dir");
    const files = scanSources([source], []);
    expect(files).toContain(localFile);
    expect(files.some(file => file.includes("/linked/"))).toBe(false);
  });
});

describe("ingestSessions", () => {
  let tempDir: string;
  let db: ReturnType<typeof initDb>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-ingest-test-"));
    db = initDb(join(tempDir, "test.db"));
  });

  afterEach(() => {
    closeDb();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("updates an appended session without replacing its identity", () => {
    const scan = Reflect.get(ingestion, "scanAndIngest");
    expect(typeof scan).toBe("function");
    const file = join(tempDir, "live.jsonl");
    const timestamp = "2026-12-09T12:00:00Z";
    const header = { type: "session", version: 3, id: "live", cwd: "/work/live", timestamp };
    const root = { type: "message", id: "a", parentId: null, timestamp, message: { role: "user", content: "Investigate failure" } };
    const reply = { type: "message", id: "b", parentId: "a", timestamp, message: { role: "assistant", content: "Fixed timeout" } };
    const changed: string[] = [];
    let parses = 0;
    const run = () => scan(db, [tempDir], [], ({ sessionId }: { sessionId: string }) => changed.push(sessionId), (path: string) => {
      parses++;
      return parseSession(path);
    });
    writeFileSync(file, [header, root].map(row => JSON.stringify(row)).join("\n"));
    expect(run()).toEqual({ added: 1, updated: 0, unchanged: 0, errors: [] });
    expect(parses).toBe(1);
    expect(run()).toEqual({ added: 0, updated: 0, unchanged: 1, errors: [] });
    expect(parses).toBe(1);
    writeFileSync(file, "\n" + JSON.stringify(reply), { flag: "a" });
    expect(run()).toEqual({ added: 0, updated: 1, unchanged: 0, errors: [] });
    expect(parses).toBe(2);
    expect(changed).toEqual(["live", "live"]);
    expect(db.query("SELECT conversation_markdown FROM conversations").all()).toEqual([
      { conversation_markdown: expect.stringContaining("Fixed timeout") },
    ]);
  });


  test("reconciles a legacy relative source path before applying an append", () => {
    const file = join(tempDir, "legacy-relative.jsonl");
    const timestamp = "2026-04-25T12:30:00Z";
    const records = [
      { type: "session", version: 3, id: "legacy-relative", cwd: "/work/legacy", timestamp },
      { type: "message", id: "root", parentId: null, timestamp, message: { role: "user", content: "Inspect the cache" } },
    ];
    writeFileSync(file, records.map(row => JSON.stringify(row)).join("\n"));
    const scan = Reflect.get(ingestion, "scanAndIngest");
    expect(scan(db, [tempDir], [], () => {}).added).toBe(1);
    db.prepare("UPDATE sessions SET source_path = ? WHERE id = ?").run(relative(process.cwd(), file), "legacy-relative");
    writeFileSync(file, "\n" + JSON.stringify({
      type: "message", id: "reply", parentId: "root", timestamp,
      message: { role: "assistant", content: "Found the stale key" },
    }), { flag: "a" });
    expect(scan(db, [tempDir], [], () => {}).updated).toBe(1);
    expect(db.query("SELECT conversation_markdown FROM conversations WHERE session_id = ?").get("legacy-relative"))
      .toEqual({ conversation_markdown: expect.stringContaining("Found the stale key") });
  });
  test("a valid empty active branch removes the previously imported conversation", () => {
    const file = join(tempDir, "empty-branch.jsonl");
    const timestamp = "2026-04-25T12:30:00Z";
    const initial = [
      { type: "session", version: 3, id: "empty-branch", cwd: "/work/branch", timestamp },
      { type: "message", id: "root", parentId: null, timestamp, message: { role: "user", content: "Try an approach" } },
      { type: "message", id: "reply", parentId: "root", timestamp, message: { role: "assistant", content: "Abandoned approach" } },
      { type: "model_usage", id: "active", parentId: "reply", activeLeafId: "reply", timestamp },
    ];
    writeFileSync(file, initial.map(row => JSON.stringify(row)).join("\n"));
    const scan = Reflect.get(ingestion, "scanAndIngest");
    const onChange = ({ sessionId }: { sessionId: string }) => refreshSessionDays(db, sessionId, 5, true);
    expect(scan(db, [tempDir], [], onChange).added).toBe(1);
    expect(db.query("SELECT count(*) AS n FROM summary_jobs").get()).toEqual({ n: 1 });

    writeFileSync(file, "\n" + JSON.stringify({
      type: "model_usage", id: "empty", parentId: null, activeLeafId: null, timestamp,
    }), { flag: "a" });
    expect(scan(db, [tempDir], [], onChange)).toEqual({ added: 0, updated: 1, unchanged: 0, errors: [] });
    expect(db.query("SELECT message_count FROM sessions WHERE id = 'empty-branch'").get()).toEqual({ message_count: 0 });
    expect(db.query("SELECT conversation_markdown FROM conversations WHERE session_id = 'empty-branch'").get())
      .toEqual({ conversation_markdown: "" });
    expect(db.query("SELECT count(*) AS n FROM session_day_contributions").get()).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM summary_jobs").get()).toEqual({ n: 0 });
  });

  test.each(["pi", "omp"] as const)("ingests only the active %s branch", (format) => {
    const timestamp = "2026-04-25T12:30:00Z";
    const file = join(tempDir, "tree-with-a-different-filename.jsonl");
    writeFileSync(file, [
      ...(format === "omp" ? [{ type: "title", v: 1, title: "Retest upload" }] : []),
      { type: "session", version: 3, id: "tree-session", cwd: "/test/work tree", timestamp },
      { type: "message", id: "root", parentId: null, timestamp, message: { role: "user", content: "Fix the upload" } },
      { type: "message", id: "old", parentId: "root", timestamp, message: { role: "assistant", content: "Abandoned approach" } },
      { type: "message", id: "new", parentId: "root", timestamp, message: { role: "assistant", content: [
        { type: "thinking", thinking: "Private reasoning" },
        { type: "text", text: "Fixed the upload" },
        { type: "toolCall", name: "read", arguments: { path: "/hidden" } },
      ] } },
      { type: "message", id: "tool", parentId: "new", timestamp, message: { role: "toolResult", content: "Private tool output" } },
      ...(format === "omp" ? [{ type: "model_usage", id: "usage", parentId: "old", activeLeafId: "tool", timestamp }] : []),
    ].map((row) => JSON.stringify(row)).join("\n") + '\n{"partial":');

    expect(ingestSessions(scanSources([tempDir], []), db)).toEqual({ ingested: 1, skipped: 0, errors: [] });
    expect(db.query("SELECT id, project_path, message_count FROM sessions").get()).toEqual({
      id: "tree-session", project_path: "/test/work tree", message_count: 2,
    });
    const html = renderSessionDetail(db, "tree-session");
    expect(html).toContain("Fixed the upload");
    expect(html).toContain(`msg-label">${format === "pi" ? "Pi" : "omp"}</div>`);
    expect(html).toContain(format === "pi" ? "pi --session " : "omp --resume ");
    expect(html).not.toMatch(/Abandoned approach|Private reasoning|Private tool output|claude --resume/);
  });

  test("ingests Evener v2 exchanges without logs, machinery, or compaction copies", () => {
    const timestamp = "2026-04-25T12:30:00Z";
    const file = join(tempDir, "evener-session.transcript.jsonl");
    writeFileSync(file, [
      { kind: "header", format_version: 2, session_id: "evener-session", working_dir: "/work/my-app", created_at: timestamp, build_version: "0.8.0" },
      { kind: "entry", seq: 0, turn: { kind: "USER_INPUT", timestamp, message: { role: "user", content: [
        { kind: "text", text: "Fix pagination" }, { kind: "text", text: "Internal machinery", machinery: true },
      ] } } },
      { kind: "entry", seq: 1, turn: { kind: "ASSISTANT", timestamp, message: { role: "assistant", content: [
        { kind: "thinking", thinking: "Private reasoning" }, { kind: "text", text: "Found the boundary bug" },
      ] } } },
      { kind: "entry", seq: 2, turn: { kind: "COMMUNICATE", timestamp, communicate: { message: "Fixed pagination" } } },
      { kind: "entry", seq: 3, turn: { kind: "USER_INPUT", timestamp, original_ordinal: 0, message: { role: "user", content: [
        { kind: "text", text: "Replay copy" },
      ] } } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    writeFileSync(join(tempDir, "evener-session.api.jsonl"), "private provider log");
    const projects = join(tempDir, "evener", "projects");
    const sessions = join(projects, "my-app", "sessions");
    const worktree = join(sessions, "evener-session", "worktrees", "checkout");
    mkdirSync(worktree, { recursive: true });
    copyFileSync(file, join(sessions, "evener-session.transcript.jsonl"));
    copyFileSync(file, join(worktree, "copied.transcript.jsonl"));
    symlinkSync(sessions, join(projects, "my-app", "alias"));
    expect(scanSources([projects], [])).toEqual([join(sessions, "evener-session.transcript.jsonl")]);
    rmSync(join(tempDir, "evener"), { recursive: true });
    writeFileSync(join(tempDir, "evener-session.log.jsonl"), "private event log");

    expect(ingestSessions(scanSources([tempDir], []), db)).toEqual({ ingested: 1, skipped: 0, errors: [] });
    expect(db.query("SELECT id, project_path, version, message_count FROM sessions").get()).toEqual({
      id: "evener-session", project_path: "/work/my-app", version: "0.8.0", message_count: 3,
    });
    const html = renderSessionDetail(db, "evener-session");
    expect(html).toContain("Fixed pagination");
    expect(html).toContain('msg-label">Evener</div>');
    expect(html).toContain("evener --dir ");
    expect(html).not.toMatch(/Internal machinery|Private reasoning|Replay copy|claude --resume/);
    expect(groupSessionsByDateAndProject(db, "2026-04-25", "my-app")[0]?.sessionIds)
      .toEqual(["evener-session"]);
  });

  test("ingests a session file into the database", () => {
    const fixturePath = join(import.meta.dir, "../tests/fixtures/test-session-1.jsonl");
    const projectDir = join(tempDir, "-Users-test-myapp");
    mkdirSync(projectDir, { recursive: true });
    const sessionFile = join(projectDir, "test-session-1.jsonl");
    copyFileSync(fixturePath, sessionFile);

    const result = ingestSessions([sessionFile], db);
    expect(result.ingested).toBe(1);
    expect(result.skipped).toBe(0);

    const sessions = db.query("SELECT * FROM sessions").all();
    expect(sessions.length).toBe(1);

    const convos = db.query("SELECT * FROM conversations").all();
    expect(convos.length).toBe(1);

    const projects = db.query("SELECT * FROM projects").all();
    expect(projects.length).toBe(1);
  });

  test("skips already-ingested sessions", () => {
    const fixturePath = join(import.meta.dir, "../tests/fixtures/test-session-1.jsonl");
    const projectDir = join(tempDir, "-Users-test-myapp");
    mkdirSync(projectDir, { recursive: true });
    const sessionFile = join(projectDir, "test-session-1.jsonl");
    copyFileSync(fixturePath, sessionFile);

    ingestSessions([sessionFile], db);
    const result = ingestSessions([sessionFile], db);
    expect(result.ingested).toBe(0);
    expect(result.skipped).toBe(1);
  });

  test("re-ingests sessions when force=true", () => {
    const fixturePath = join(import.meta.dir, "../tests/fixtures/test-session-1.jsonl");
    const projectDir = join(tempDir, "-Users-test-myapp");
    mkdirSync(projectDir, { recursive: true });
    const sessionFile = join(projectDir, "test-session-1.jsonl");
    copyFileSync(fixturePath, sessionFile);

    const first = ingestSessions([sessionFile], db);
    expect(first.ingested).toBe(1);
    expect(first.errors.length).toBe(0);

    const second = ingestSessions([sessionFile], db, true);
    expect(second.ingested).toBe(1);
    expect(second.skipped).toBe(0);
    expect(second.errors.length).toBe(0);

    const sessions = db.query("SELECT * FROM sessions").all();
    expect(sessions.length).toBe(1);

    const convos = db.query("SELECT * FROM conversations").all();
    expect(convos.length).toBe(1);
  });

  test("marks sessions in /subagents/ paths as is_subagent=1", () => {
    const fixturePath = join(import.meta.dir, "../tests/fixtures/test-session-1.jsonl");
    const subagentDir = join(tempDir, "-Users-test-myapp", "subagents");
    mkdirSync(subagentDir, { recursive: true });
    const sessionFile = join(subagentDir, "test-session-1.jsonl");
    copyFileSync(fixturePath, sessionFile);

    ingestSessions([sessionFile], db);
    const session = db.query("SELECT is_subagent FROM sessions").get() as { is_subagent: number } | null;
    expect(session?.is_subagent).toBe(1);
  });

  test("marks regular sessions as is_subagent=0", () => {
    const fixturePath = join(import.meta.dir, "../tests/fixtures/test-session-1.jsonl");
    const projectDir = join(tempDir, "-Users-test-myapp");
    mkdirSync(projectDir, { recursive: true });
    const sessionFile = join(projectDir, "test-session-1.jsonl");
    copyFileSync(fixturePath, sessionFile);

    ingestSessions([sessionFile], db);
    const session = db.query("SELECT is_subagent FROM sessions").get() as { is_subagent: number } | null;
    expect(session?.is_subagent).toBe(0);
  });

  test("ingests a Codex session file into the database", () => {
    const fixturePath = join(import.meta.dir, "../tests/fixtures/test-codex-session-1.jsonl");
    const codexDir = join(tempDir, "2026", "02", "24");
    mkdirSync(codexDir, { recursive: true });
    const sessionFile = join(codexDir, "rollout-2026-02-24T09-00-00-019bf429-646d-70c2-a8b8-a0d69db3f01d.jsonl");
    copyFileSync(fixturePath, sessionFile);

    const result = ingestSessions([sessionFile], db);
    expect(result.ingested).toBe(1);
    expect(result.errors.length).toBe(0);

    const session = db.query("SELECT id, project_path, version, message_count FROM sessions").get() as {
      id: string;
      project_path: string;
      version: string;
      message_count: number;
    } | null;
    expect(session).toBeTruthy();
    expect(session?.id).toBe("019bf429-646d-70c2-a8b8-a0d69db3f01d");
    expect(session?.project_path).toBe("/Users/peteror/Code/engineering-notebook");
    expect(session?.version).toBe("0.99.0-alpha.23");
    expect(session?.message_count).toBe(2);
  });
});
