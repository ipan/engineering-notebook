import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import type { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { initDb, closeDb } from "../db";
import {
  defaultConfig,
  loadConfig,
  saveConfig,
} from "../config";
import { SyncManager } from "../sync";
import { createApp } from "./server";

describe("server", () => {
  let tempDir: string;
  let syncManager: SyncManager;
  let configPath: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "notebook-server-test-"));
    const db = initDb(join(tempDir, "test.db"));

    configPath = join(tempDir, "config.json");

    const config = defaultConfig();
    saveConfig(configPath, config);
    syncManager = new SyncManager(config, db);
    app = createApp(db, syncManager, configPath);
  });

  afterEach(async () => {
    syncManager.stopTimer();
    await syncManager.waitForIdle();
    closeDb();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Build a FormData with all required settings fields plus any extras */
  function settingsForm(
    extras: Record<string, string> = {}
  ): FormData {
    const form = new FormData();
    form.append("summary_instructions", "");
    form.append("day_start_hour", "5");
    form.append("sources", "~/.claude/projects");
    form.append("exclude", "-private-tmp*");
    form.append("port", "3000");
    form.append("auto_sync_interval", "60");
    for (const [k, v] of Object.entries(extras)) {
      form.append(k, v);
    }
    return form;
  }

  describe("POST /settings remote source parsing", () => {
    test("saves remote sources with non-sequential (timestamp) indices", async () => {
      const res = await app.request("/settings", {
        method: "POST",
        body: settingsForm({
          remote_name_1709000000000: "Example A",
          remote_host_1709000000000: "user@work.example.invalid",
          remote_path_1709000000000: "~/.claude/projects",
          remote_enabled_1709000000000: "on",
          remote_name_1709000099999: "Example B",
          remote_host_1709000099999: "user@home.example.invalid",
          remote_path_1709000099999: "/data/claude/projects",
          remote_enabled_1709000099999: "on",
        }),
      });

      expect(res.status).toBe(302);
      const saved = loadConfig(configPath);
      expect(saved.remote_sources).toHaveLength(2);
      expect(saved.remote_sources[0]!.name).toBe("Example A");
      expect(saved.remote_sources[0]!.host).toBe("user@work.example.invalid");
      expect(saved.remote_sources[1]!.name).toBe("Example B");
      expect(saved.remote_sources[1]!.path).toBe("/data/claude/projects");

      const settings = await app.request("/settings");
      expect(await settings.text()).toContain("user@work.example.invalid");
    });

    test("saves remote sources with sequential indices", async () => {
      const res = await app.request("/settings", {
        method: "POST",
        body: settingsForm({
          remote_name_0: "Server A",
          remote_host_0: "user@server-a",
          remote_path_0: "~/.claude/projects",
          remote_enabled_0: "on",
          remote_name_1: "Server B",
          remote_host_1: "user@server-b",
          remote_path_1: "~/.claude/projects",
          // no remote_enabled_1 → disabled
        }),
      });

      expect(res.status).toBe(302);
      const saved = loadConfig(configPath);
      expect(saved.remote_sources).toHaveLength(2);
      expect(saved.remote_sources[0]!.enabled).toBe(true);
      expect(saved.remote_sources[1]!.enabled).toBe(false);
    });

    test("saves mix of sequential and timestamp indices", async () => {
      const res = await app.request("/settings", {
        method: "POST",
        body: settingsForm({
          remote_name_0: "Existing",
          remote_host_0: "user@existing",
          remote_path_0: "~/.claude/projects",
          remote_enabled_0: "on",
          remote_name_1709999999999: "Newly Added",
          remote_host_1709999999999: "user@new-host",
          remote_path_1709999999999: "/custom/path",
          remote_enabled_1709999999999: "on",
        }),
      });

      expect(res.status).toBe(302);
      const saved = loadConfig(configPath);
      expect(saved.remote_sources).toHaveLength(2);
      const existing = saved.remote_sources.find((r) => r.name === "Existing");
      const added = saved.remote_sources.find((r) => r.name === "Newly Added");
      expect(existing).toBeTruthy();
      expect(added).toBeTruthy();
      expect(added!.path).toBe("/custom/path");
    });

    test("saves auto_sync_interval", async () => {
      const form = settingsForm();
      form.set("auto_sync_interval", "30");

      const res = await app.request("/settings", {
        method: "POST",
        body: form,
      });

      expect(res.status).toBe(302);
      const saved = loadConfig(configPath);
      expect(saved.auto_sync_interval).toBe(30);
    });

    test("saves summary provider, model, and reasoning effort", async () => {
      const res = await app.request("/settings", {
        method: "POST",
        body: settingsForm({
          summary_provider: "codex",
          summary_model: "gpt-test",
          summary_reasoning_effort: "high",
        }),
        headers: { Host: "localhost", Origin: "http://localhost" },
      });
      expect(res.status).toBe(302);
      const saved = loadConfig(configPath);
      expect([saved.summary_provider, saved.summary_model, saved.summary_reasoning_effort]).toEqual(["codex", "gpt-test", "high"]);
    });
  });


  test("rejects non-local hosts and cross-origin writes", async () => {
    const hostRejected = await app.request("/", { headers: { Host: "example.invalid" } });
    const originRejected = await app.request("/api/sync", {
      method: "POST",
      headers: { Host: "localhost", Origin: "https://example.invalid" },
    });
    expect(hostRejected.status).toBe(403);
    expect(originRejected.status).toBe(403);
  });

  test("rejects HTTPS origin against the local HTTP server", async () => {
    const response = await app.request("/api/sync", {
      method: "POST",
      headers: { Host: "localhost", Origin: "https://localhost" },
    });
    expect(response.status).toBe(403);
  });

  test("project reads render without invoking on-demand summarization", async () => {
    const response = await app.request("/projects?project=unknown");
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("hx-get=\"/api/projects/summarize");
  });
  describe("sync API routes", () => {
    test("GET /api/sync/status returns status HTML", async () => {
      const res = await app.request("/api/sync/status");
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("sync-status-panel");
      expect(html).toContain("No sync has run yet");
    });

    test("POST /api/sync returns syncing status", async () => {
      const res = await app.request("/api/sync", { method: "POST" });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("sync-status-panel");
    });
  });
});
