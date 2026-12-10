import { basename } from "path";
import type { ParsedMessage } from "./parser";

export type SessionFormat = "claude" | "codex" | "pi" | "omp" | "evener";
export type SessionRecord = Record<string, unknown>;

export type SessionContent = {
  sessionId: string;
  parentSessionId: string | null;
  projectPath: string;
  sourceFormat: SessionFormat;
  isSubagent: boolean;
  gitBranch: string | null;
  version: string | null;
  startedAt: string;
  endedAt: string | null;
  messages: ParsedMessage[];
  emptyActiveBranch?: boolean;
};

export const assistantNames: Record<SessionFormat, string> = {
  claude: "Claude", codex: "Codex", pi: "Pi", omp: "omp", evener: "Evener",
};

function asRecord(value: unknown): SessionRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as SessionRecord
    : undefined;
}

export function* sessionRecords(raw: string): Generator<SessionRecord> {
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = asRecord(JSON.parse(line));
      if (record) yield record;
    } catch {
      // Active sessions can end in a partially written line.
    }
  }
}

function visibleText(content: unknown, partType: "type" | "kind", separator: string): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const value of content) {
    const part = asRecord(value);
    if (part?.[partType] === "text" && !part.machinery && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join(separator).trim();
}

export function parseTreeSession(
  header: SessionRecord, records: Iterable<SessionRecord>, filePath: string, ompTitle: boolean,
): SessionContent {
  const fileId = basename(filePath, ".jsonl");
  const startedAt = typeof header.timestamp === "string" ? header.timestamp : "";
  const version = typeof header.version === "number" ? header.version : 1;
  const entries = new Map<string, SessionRecord>();
  const messages: ParsedMessage[] = [];
  let endedAt = startedAt;
  let fallbackLeaf: string | undefined;
  let leaf: string | null | undefined;
  let emptyActiveBranch = false;
  let isOmp = ompTitle || filePath.replace(/\\/g, "/").includes("/.omp/");

  function append(entry: SessionRecord) {
    if (entry.type !== "message") return;
    const message = asRecord(entry.message);
    const role = message?.role;
    if (role !== "user" && role !== "assistant") return;
    const text = visibleText(message?.content, "type", "\n");
    if (text) messages.push({ role, text, timestamp: typeof entry.timestamp === "string" ? entry.timestamp : startedAt });
  }

  for (const entry of records) {
    if (entry.runtime || "activeLeafId" in entry) isOmp = true;
    if (version < 2) {
      if (typeof entry.timestamp === "string") endedAt = entry.timestamp;
      append(entry);
      continue;
    }
    if (typeof entry.id !== "string") continue;
    entries.set(entry.id, entry);
    if (entry.activeLeafId === null) {
      leaf = null;
      emptyActiveBranch = true;
    } else if (typeof entry.activeLeafId === "string") {
      leaf = entry.activeLeafId;
      emptyActiveBranch = false;
    } else {
      leaf = fallbackLeaf = entry.id;
      emptyActiveBranch = false;
    }
  }

  if (typeof leaf === "string" && !entries.has(leaf)) leaf = fallbackLeaf;
  for (let id = leaf; typeof id === "string";) {
    const entry = entries.get(id);
    if (!entry) break;
    if (id === leaf && typeof entry.timestamp === "string") endedAt = entry.timestamp;
    append(entry);
    entries.delete(id); // The index is transient; deletion also stops corrupt cycles.
    id = typeof entry.parentId === "string" ? entry.parentId : null;
  }
  if (version >= 2) messages.reverse();

  let parentSessionId = null;
  if (typeof header.parentSession === "string" && header.parentSession) {
    const name = basename(header.parentSession, ".jsonl");
    parentSessionId = header.parentSession.endsWith(".jsonl") ? name.slice(name.indexOf("_") + 1) : name;
  }
  return {
    sessionId: typeof header.id === "string" ? header.id : fileId,
    parentSessionId,
    projectPath: typeof header.cwd === "string" ? header.cwd : "",
    sourceFormat: isOmp ? "omp" : "pi",
    isSubagent: filePath.replace(/\\/g, "/").includes("/subagents/"),
    gitBranch: null,
    version: String(version),
    startedAt,
    endedAt: endedAt || null,
    messages,
    emptyActiveBranch: version >= 2 && leaf === null && emptyActiveBranch,
  };
}

export function parseEvenerSession(
  header: SessionRecord, records: Iterable<SessionRecord>, filePath: string,
): SessionContent {
  const startedAt = typeof header.created_at === "string" ? header.created_at : "";
  const parentSessionId = typeof header.parent_session_id === "string" ? header.parent_session_id : null;
  const messages: ParsedMessage[] = [];
  let endedAt = startedAt;
  for (const entry of records) {
    if (entry.kind !== "entry") continue;
    const turn = asRecord(entry.turn);
    if (!turn || turn.original_ordinal != null) continue;
    const timestamp = typeof turn.timestamp === "string" ? turn.timestamp : startedAt;
    endedAt = timestamp;
    const content = asRecord(turn.message)?.content;
    if (turn.kind === "USER_INPUT" || (turn.kind === "STEERING" && turn.steering_source === "user")) {
      const text = visibleText(content, "kind", "");
      if (text) messages.push({ role: "user", text, timestamp });
    } else if (turn.kind === "ASSISTANT" && !turn.quiet_companion && !turn.quiet_yield) {
      const text = visibleText(content, "kind", "");
      if (text) messages.push({ role: "assistant", text, timestamp });
    } else if (turn.kind === "COMMUNICATE") {
      const text = asRecord(turn.communicate)?.message;
      if (typeof text === "string" && text.trim()) messages.push({ role: "assistant", text: text.trim(), timestamp });
    }
  }
  return {
    sessionId: typeof header.session_id === "string" ? header.session_id : basename(filePath, ".transcript.jsonl"),
    parentSessionId,
    projectPath: typeof header.working_dir === "string" ? header.working_dir : "",
    sourceFormat: "evener",
    isSubagent: parentSessionId !== null,
    gitBranch: null,
    version: typeof header.build_version === "string" ? header.build_version : null,
    startedAt,
    endedAt: endedAt || null,
    messages,
  };
}
