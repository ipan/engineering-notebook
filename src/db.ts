import { Database } from "bun:sqlite";
import { mkdirSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

let _db: Database | null = null;

export function initDb(dbPath: string): Database {
  const resolvedPath = dbPath.startsWith("~/")
    ? join(homedir(), dbPath.slice(2))
    : dbPath;
  mkdirSync(dirname(resolvedPath), { recursive: true });

  const db = new Database(resolvedPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      first_session_at TEXT,
      last_session_at TEXT,
      session_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      parent_session_id TEXT,
      project_id TEXT NOT NULL REFERENCES projects(id),
      project_path TEXT NOT NULL,
      source_path TEXT NOT NULL,
      source_format TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      git_branch TEXT,
      version TEXT,
      message_count INTEGER NOT NULL DEFAULT 0,
      ingested_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
      conversation_markdown TEXT NOT NULL,
      extracted_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS journal_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      session_ids TEXT NOT NULL DEFAULT '[]',
      headline TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL,
      topics TEXT NOT NULL DEFAULT '[]',
      commits TEXT,
      generated_at TEXT NOT NULL,
      model_used TEXT NOT NULL,
      UNIQUE(date, project_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
    CREATE INDEX IF NOT EXISTS idx_journal_date ON journal_entries(date);
    CREATE INDEX IF NOT EXISTS idx_journal_project ON journal_entries(project_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source_path);

    CREATE TABLE IF NOT EXISTS ingest_checkpoints (
      source_path TEXT PRIMARY KEY,
      device TEXT NOT NULL,
      inode TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      ctime_ms REAL NOT NULL,
      parser_revision INTEGER NOT NULL,
      session_id TEXT
    );

    CREATE TABLE IF NOT EXISTS session_day_contributions (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      conversation TEXT NOT NULL,
      PRIMARY KEY (session_id, date)
    );

    CREATE TABLE IF NOT EXISTS summary_jobs (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      desired_revision TEXT NOT NULL,
      processed_revision TEXT,
      due_at_ms INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      paused INTEGER NOT NULL DEFAULT 0,
      summary_settings_revision TEXT,
      PRIMARY KEY (project_id, date)
    );

    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Migrations
  try {
    db.exec(`ALTER TABLE journal_entries ADD COLUMN open_questions TEXT NOT NULL DEFAULT '[]'`);
  } catch {
    // Column already exists — ignore
  }
  try {
    db.exec(`ALTER TABLE sessions ADD COLUMN is_subagent INTEGER NOT NULL DEFAULT 0`);
  } catch {
    // Column already exists — ignore
  }
  if (!db.query("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'source_format'").get()) {
    db.exec("ALTER TABLE sessions ADD COLUMN source_format TEXT");
  }

  if (!db.query("SELECT 1 FROM pragma_table_info('summary_jobs') WHERE name = 'last_outcome'").get()) {
    db.exec("ALTER TABLE summary_jobs ADD COLUMN last_outcome TEXT");
  }
  if (!db.query("SELECT 1 FROM pragma_table_info('summary_jobs') WHERE name = 'summary_settings_revision'").get()) {
    db.exec("ALTER TABLE summary_jobs ADD COLUMN summary_settings_revision TEXT");
  }

  _db = db;
  return db;
}

export function getDb(dbPath?: string): Database {
  if (_db) return _db;
  if (!dbPath) throw new Error("Database not initialized — call initDb first");
  return initDb(dbPath);
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}
