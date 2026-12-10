#!/usr/bin/env bun

import { loadConfig } from "./config";
import { initDb } from "./db";

const command = process.argv[2] && !process.argv[2]!.startsWith("-") ? process.argv[2] : "serve";

switch (command) {
  case "serve": {
    const config = loadConfig();
    const db = initDb(config.db_path);
    const { SyncManager } = await import("./sync");
    const syncManager = new SyncManager(config, db);
    const { createApp } = await import("./web/server");
    const app = createApp(db, syncManager);
    syncManager.startTimer();

    const port = (() => {
      const portIdx = process.argv.indexOf("--port");
      return portIdx !== -1 ? parseInt(process.argv[portIdx + 1]!) : config.port;
    })();

    const url = `http://127.0.0.1:${port}`;
    const server = Bun.serve({
      fetch: app.fetch,
      port,
      hostname: "127.0.0.1",
    });
    console.log(`Engineering Notebook running at ${server.url}`);
    if (!process.argv.includes("--no-open")) {
      const opener = process.platform === "darwin" ? "open"
        : process.platform === "win32" ? "cmd" : "xdg-open";
      const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
      try {
        Bun.spawn([opener, ...args], { stdout: "ignore", stderr: "ignore" });
      } catch {
        console.error(`Could not open a browser. Visit ${server.url}`);
      }
    }
    break;
  }
  default:
    console.error("Use the notebook UI to scan sessions and generate summaries.");
    process.exit(1);
}
