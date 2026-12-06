import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { loadConfig, saveConfig, defaultConfig, expandPath, type Config } from "./config";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { tmpdir } from "os";

const standardSources = [
  "~/.claude/projects",
  "~/.codex/sessions",
  "~/.pi/agent/sessions",
  "~/.omp/agent/sessions",
  join(process.env.XDG_STATE_HOME || "~/.local/state", "evener", "projects"),
];

describe("config", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("defaultConfig has expected shape", () => {
    const config = defaultConfig();
    expect(config.sources).toEqual(standardSources);
    expect(config.exclude).toContain("-private-tmp*");
    expect(config.port).toBe(3000);
    expect(config.db_path).toContain("notebook.db");
  });

  test("loadConfig returns default when no file exists", () => {
    const config = loadConfig(join(tempDir, "nonexistent.json"));
    expect(config.sources).toEqual(standardSources);
  });

  test("saveConfig writes and loadConfig reads back", () => {
    const configPath = join(tempDir, "config.json");
    const config: Config = {
      sources: ["/custom/path"],
      exclude: ["test-*"],
      db_path: join(tempDir, "test.db"),
      port: 4000,
      day_start_hour: 5,
      summary_provider: "codex",
      summary_model: "gpt-6.1-sol",
      summary_reasoning_effort: "high",
      summary_instructions: "",
      remote_sources: [],
      auto_sync_interval: 60,
    };
    saveConfig(configPath, config);
    const loaded = loadConfig(configPath);
    expect(loaded).toEqual(config);
  });

  test.each([
    ["~/.claude/projects"],
    ["~/.claude/projects", "~/.codex/sessions"],
  ].map((sources) => [sources] as const))("migrates legacy default sources %j", (sources) => {
    const configPath = join(tempDir, "legacy-config.json");
    writeFileSync(configPath, JSON.stringify({ sources }));

    const loaded = loadConfig(configPath);
    expect(loaded.sources).toEqual(standardSources);
  });

  test("preserves a customized source list", () => {
    const configPath = join(tempDir, "custom-config.json");
    const sources = ["~/.claude/projects", "/custom/path"];
    writeFileSync(configPath, JSON.stringify({ sources }));

    const loaded = loadConfig(configPath);
    expect(loaded.sources).toEqual(sources);
  });
});

describe("expandPath", () => {
  test("expands leading ~/ to home directory", () => {
    const result = expandPath("~/.claude/projects");
    expect(result).toBe(join(homedir(), ".claude/projects"));
  });

  test("leaves absolute paths unchanged", () => {
    const abs = "/usr/local/bin";
    expect(expandPath(abs)).toBe(abs);
  });

  test("leaves relative paths unchanged", () => {
    expect(expandPath("relative/path")).toBe("relative/path");
  });

  test("does not expand ~ without trailing slash", () => {
    expect(expandPath("~")).toBe("~");
  });
});
