import { lstatSync, readdirSync, statSync } from "fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "path";
import { Database } from "bun:sqlite";
import { parseSession, type ParsedSession } from "./parser";

/** Scan source directories for .jsonl session files, applying exclude patterns */
export function scanSources(
  sources: string[],
  exclude: string[]
): string[] {
  const files: string[] = [];
  const isExcluded = (name: string): boolean =>
    exclude.some((pattern) => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(
        "^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$"
      );
      return regex.test(name);
    });

  for (const source of sources) {
    // Evener's project state also contains worktrees and nested job artifacts.
    const evenerProjects = basename(source) === "projects" && basename(dirname(source)) === "evener";
    const stack = [source];

    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = join(dir, entry);
        let stat;
        try {
          stat = lstatSync(fullPath);
        } catch {
          continue;
        }

        if (evenerProjects) {
          if (dir === source || dirname(dir) === source) {
            if (stat.isDirectory() && (dir === source || entry === "sessions") &&
                !isExcluded(entry) && !isExcluded(relative(source, fullPath))) {
              stack.push(fullPath);
            }
          } else if (stat.isFile() && entry.endsWith(".transcript.jsonl")) {
            files.push(fullPath);
          }
          continue;
        }

        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          const relPath = relative(source, fullPath);
          if (isExcluded(entry) || isExcluded(relPath)) continue;
          stack.push(fullPath);
          continue;
        }

        if (entry.endsWith(".jsonl") && !entry.endsWith(".api.jsonl") && !entry.endsWith(".log.jsonl")) {
          files.push(fullPath);
        }
      }
    }
  }

  return files;
}

/** Ingest session files into the database */
export function ingestSessions(
  files: string[],
  db: Database,
  force = false
): { ingested: number; skipped: number; errors: string[] } {
  let ingested = 0;
  let skipped = 0;
  const errors: string[] = [];

  const checkStmt = db.query("SELECT id FROM sessions WHERE source_path = ?");
  const checkSessionId = db.query("SELECT id FROM sessions WHERE id = ?");
  const insertProject = db.prepare(`
    INSERT INTO projects (id, path, display_name, session_count)
    VALUES (?, ?, ?, 0)
    ON CONFLICT(id) DO UPDATE SET path = excluded.path
  `);
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, parent_session_id, project_id, project_path, source_path, source_format, started_at, ended_at, git_branch, version, message_count, is_subagent, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `);
  const insertConvo = db.prepare(`
    INSERT INTO conversations (session_id, conversation_markdown, extracted_at)
    VALUES (?, ?, datetime('now'))
  `);
  const deleteConvo = db.prepare(`DELETE FROM conversations WHERE session_id = ?`);
  const deleteSession = db.prepare(`DELETE FROM sessions WHERE id = ?`);

  for (const file of files) {
    if (!force) {
      const existing = checkStmt.get(file);
      if (existing) {
        skipped++;
        continue;
      }
    }

    try {
      const session = parseSession(file);

      if (session.messageCount === 0) {
        skipped++;
        continue;
      }

      // Skip if session ID already exists (e.g., same session in multiple project dirs)
      if (!force) {
        const existingById = checkSessionId.get(session.sessionId);
        if (existingById) {
          skipped++;
          continue;
        }
      }

      const projectId = session.projectName;

      db.transaction(() => {
        if (force) {
          deleteConvo.run(session.sessionId);
          deleteSession.run(session.sessionId);
        }
        insertProject.run(
          projectId,
          session.projectPath,
          session.projectName
        );
        insertSession.run(
          session.sessionId,
          session.parentSessionId,
          projectId,
          session.projectPath,
          file,
          session.sourceFormat,
          session.startedAt,
          session.endedAt,
          session.gitBranch,
          session.version,
          session.messageCount,
          session.isSubagent ? 1 : 0
        );
        insertConvo.run(session.sessionId, session.toMarkdown());
      })();

      ingested++;
    } catch (err) {
      errors.push(`${file}: ${err}`);
    }
  }

  // Update project aggregate fields
  db.exec(`
    UPDATE projects SET
      first_session_at = (SELECT MIN(started_at) FROM sessions WHERE sessions.project_id = projects.id),
      last_session_at = (SELECT MAX(started_at) FROM sessions WHERE sessions.project_id = projects.id),
      session_count = (SELECT COUNT(*) FROM sessions WHERE sessions.project_id = projects.id)
  `);

  return { ingested, skipped, errors };

}
export type SessionChange = { sessionId: string; added: boolean };
export type ScanStats = { added: number; updated: number; unchanged: number; errors: string[] };

const PARSER_REVISION = 1;

type FileIdentity = {
  device: string;
  inode: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

function fileIdentity(path: string): FileIdentity {
  const stat = statSync(path);
  return {
    device: String(stat.dev),
    inode: String(stat.ino),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.device === b.device && a.inode === b.inode && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Ingest only files whose filesystem identity changed since their last successful read. */
export function scanAndIngest(
  db: Database,
  sources: string[],
  exclude: string[],
  onChange: (change: SessionChange) => void,
  parse: (sourcePath: string) => ParsedSession = parseSession,
): ScanStats {
  const stats: ScanStats = { added: 0, updated: 0, unchanged: 0, errors: [] };
  let projectsChanged = false;
  const cached = db.query(
    "SELECT device, inode, size, mtime_ms AS mtimeMs, ctime_ms AS ctimeMs, parser_revision FROM ingest_checkpoints WHERE source_path = ?"
  );
  const oldSession = db.query(
    `SELECT s.id, s.source_path, s.message_count, c.conversation_markdown
     FROM sessions s LEFT JOIN conversations c ON c.session_id = s.id WHERE s.id = ?`
  );
  const writeCheckpoint = db.prepare(`
    INSERT INTO ingest_checkpoints
      (source_path, device, inode, size, mtime_ms, ctime_ms, parser_revision, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_path) DO UPDATE SET
      device = excluded.device, inode = excluded.inode, size = excluded.size,
      mtime_ms = excluded.mtime_ms, ctime_ms = excluded.ctime_ms,
      parser_revision = excluded.parser_revision, session_id = excluded.session_id
  `);
  const insertProject = db.prepare(`
    INSERT INTO projects (id, path, display_name, session_count) VALUES (?, ?, ?, 0)
    ON CONFLICT(id) DO UPDATE SET path = excluded.path
  `);
  const upsertSession = db.prepare(`
    INSERT INTO sessions
      (id, parent_session_id, project_id, project_path, source_path, source_format, started_at, ended_at,
       git_branch, version, message_count, is_subagent, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      parent_session_id = excluded.parent_session_id, project_id = excluded.project_id,
      project_path = excluded.project_path, source_path = excluded.source_path,
      source_format = excluded.source_format, started_at = excluded.started_at,
      ended_at = excluded.ended_at, git_branch = excluded.git_branch, version = excluded.version,
      message_count = excluded.message_count, is_subagent = excluded.is_subagent,
      ingested_at = datetime('now')
  `);
  const upsertConversation = db.prepare(`
    INSERT INTO conversations (session_id, conversation_markdown, extracted_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(session_id) DO UPDATE SET
      conversation_markdown = excluded.conversation_markdown, extracted_at = datetime('now')
  `);

  for (const file of scanSources(sources, exclude)) {
    const sourcePath = normalize(isAbsolute(file) ? file : resolve(file));
    try {
      const before = fileIdentity(sourcePath);
      const checkpoint = cached.get(sourcePath) as (FileIdentity & { parser_revision: number }) | null;
      if (checkpoint && checkpoint.parser_revision === PARSER_REVISION && sameIdentity(checkpoint, before)) {
        stats.unchanged++;
        continue;
      }

      const session = parse(sourcePath);
      const after = fileIdentity(sourcePath);
      if (!sameIdentity(before, after)) {
        stats.errors.push(`${sourcePath}: file changed during read; will retry next scan`);
        continue;
      }

      db.transaction(() => {
        const existing = oldSession.get(session.sessionId) as {
          id: string; source_path: string; message_count: number; conversation_markdown: string | null;
        } | null;
        const hasProjection = session.messageCount > 0 || (session.emptyActiveBranch && existing !== null);
        if (hasProjection) {
          const markdown = session.messageCount > 0 ? session.toMarkdown() : "";
          const added = !existing;
          // A duplicate representation must not replace the first imported source.
          if (!existing || resolve(existing.source_path) === sourcePath) {
            const changed = !existing || existing.conversation_markdown !== markdown ||
              existing.source_path !== sourcePath || existing.message_count !== session.messageCount;
            if (changed) {
              projectsChanged = true;
              insertProject.run(session.projectName, session.projectPath, session.projectName);
              upsertSession.run(
                session.sessionId, session.parentSessionId, session.projectName, session.projectPath,
                sourcePath, session.sourceFormat, session.startedAt, session.endedAt,
                session.gitBranch, session.version, session.messageCount, session.isSubagent ? 1 : 0,
              );
              upsertConversation.run(session.sessionId, markdown);
              onChange({ sessionId: session.sessionId, added });
              if (added) stats.added++;
              else stats.updated++;
            } else {
              stats.unchanged++;
            }
          } else {
            stats.unchanged++;
          }
        } else {
          stats.unchanged++;
        }
        writeCheckpoint.run(
          sourcePath, after.device, after.inode, after.size, after.mtimeMs, after.ctimeMs,
          PARSER_REVISION, hasProjection ? session.sessionId : null,
        );
      })();
    } catch (err) {
      stats.errors.push(`${sourcePath}: ${err}`);
    }
  }

  if (projectsChanged) {
    db.exec(`
      UPDATE projects SET
        first_session_at = (SELECT MIN(started_at) FROM sessions WHERE sessions.project_id = projects.id),
        last_session_at = (SELECT MAX(started_at) FROM sessions WHERE sessions.project_id = projects.id),
        session_count = (SELECT COUNT(*) FROM sessions WHERE sessions.project_id = projects.id)
    `);
  }
  return stats;
}
