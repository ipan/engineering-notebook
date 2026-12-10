import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { closeDb, initDb } from "../../db";
import { renderProjectTimeline } from "./projects";

describe("project timeline summary state", () => {
  let tempDir: string;
  let db: ReturnType<typeof initDb>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-project-state-"));
    db = initDb(join(tempDir, "notebook.db"));
    db.exec(`
      INSERT INTO projects (id, path, display_name, session_count) VALUES ('p', '/work/p', 'Project', 1);
      INSERT INTO sessions (id, project_id, project_path, source_path, started_at, message_count, ingested_at)
      VALUES ('s', 'p', '/work/p', '/tmp/s.jsonl', '2020-01-02T10:00:00Z', 1, datetime('now'));
      INSERT INTO conversations (session_id, conversation_markdown, extracted_at)
      VALUES ('s', '**User (2020-01-02 10:00):** Work\n**Pi (2020-01-02 10:01):** Done.', datetime('now'));
    `);
  });

  afterEach(() => {
    closeDb();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("distinguishes history that needs backfill from queued work", () => {
    const historical = renderProjectTimeline(db, "p");
    expect(historical).toContain("Backfill History");
    expect(historical).not.toContain("Summary queued");

    db.prepare(`INSERT INTO summary_jobs (project_id, date, desired_revision, due_at_ms)
      VALUES ('p', '2020-01-02', 'revision', 9999999999999)`).run();
    expect(renderProjectTimeline(db, "p")).toContain("Summary queued");
  });
});
