import { readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { dirname, join } from "path";
import { homedir } from "os";

export type RemoteSource = {
  name: string;
  host: string;
  path: string;
  enabled: boolean;
};

export type SummaryConfig = {
  summary_provider: "codex" | "claude";
  summary_model: string;
  summary_reasoning_effort: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  summary_instructions: string;
};

export const defaultSummaryConfig: Readonly<SummaryConfig> = {
  summary_provider: "codex",
  summary_model: "",
  summary_reasoning_effort: "low",
  summary_instructions: "",
};

export type Config = SummaryConfig & {
  sources: string[];
  exclude: string[];
  db_path: string;
  port: number;
  day_start_hour: number;
  remote_sources: RemoteSource[];
  auto_sync_interval: number;
};

const legacySources = ["~/.claude/projects", "~/.codex/sessions"] as const;

export function defaultConfig(): Config {
  const configDir = join(homedir(), ".config", "engineering-notebook");
  return {
    sources: [
      ...legacySources,
      "~/.pi/agent/sessions",
      "~/.omp/agent/sessions",
      join(process.env.XDG_STATE_HOME || "~/.local/state", "evener", "projects"),
    ],
    exclude: ["-private-tmp*", "*-skill-test-*"],
    db_path: join(configDir, "notebook.db"),
    port: 3000,
    day_start_hour: 5,
    ...defaultSummaryConfig,
    remote_sources: [],
    auto_sync_interval: 60,
  };
}

export function resolveConfigPath(): string {
  return join(homedir(), ".config", "engineering-notebook", "config.json");
}

export function loadConfig(path?: string): Config {
  const configPath = path ?? resolveConfigPath();
  if (!existsSync(configPath)) {
    return defaultConfig();
  }
  const raw = readFileSync(configPath, "utf-8");
  const parsed = JSON.parse(raw) as Partial<Config>;
  const defaults = defaultConfig();
  const config = { ...defaults, ...parsed };

  // Upgrade only lists that exactly match a previously shipped default.
  if (
    Array.isArray(parsed.sources) &&
    (parsed.sources.length === 1 || parsed.sources.length === legacySources.length) &&
    parsed.sources.every((source, index) => source === legacySources[index])
  ) {
    config.sources = defaults.sources;
  }
  return config;
}

export function saveConfig(path: string, config: Config): void {
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
}

/** Expand ~ to homedir in a path */
export function expandPath(p: string): string {
  if (p.startsWith("~/")) {
    return join(homedir(), p.slice(2));
  }
  return p;
}
