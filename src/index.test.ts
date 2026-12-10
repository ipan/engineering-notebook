import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

test.each(["ingest", "summarize"])("%s is no longer a direct writer", async (command) => {
  const home = mkdtempSync(join(tmpdir(), "notebook-ui-command-test-"));
  try {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), command], {
      env: { ...process.env, HOME: home, CODEX_HOME: join(home, ".codex") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      proc.stdout.text(), proc.stderr.text(), proc.exited,
    ]);
    expect(exitCode).not.toBe(0);
    expect(`${stdout}\n${stderr}`).toContain("Use the notebook UI");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
