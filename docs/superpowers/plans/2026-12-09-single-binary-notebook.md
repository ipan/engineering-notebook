# Single-Binary Notebook Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Launch Engineering Notebook from one Bun executable, scan from the UI, and summarize changed work automatically.

**Architecture:** Keep Hono, HTMX, SQLite, and all five parsers. Persist file checkpoints, per-session logical-day contributions, and a revisioned summary queue in the existing database. One server-side coordinator owns manual and scheduled work.

**Tech Stack:** Bun standalone compiler, `bun:sqlite`, Hono, HTMX, Codex CLI.

**Spec:** The accepted Bun/browser proposal in this conversation; its contract is restated below.

## Global Constraints

- Keep existing journal URLs, database and configuration paths, custom sources, SSH sources, parser behavior, and calendar feed. Add schema migrations; do not rebuild the database or delete archived sessions when source files disappear.
- Ship one notebook executable per target, with embedded UI assets and no Bun install. ChatGPT sign-in still requires an installed Codex CLI; optional SSH sync requires SSH and rsync. Preserve the Claude provider and its existing setup requirements; verify packaging separately.
- Scan once after startup, periodically while running, and on **Scan Now**. Preserve the existing interval unit (minutes; zero disables repeats). Closing the browser does not stop the server; stopping the executable does.
- On upgrade, preserve existing entries. Do not queue unchanged historical work automatically. On first launch or after discovering preexisting historical files, show an explicit **Backfill history** action for groups lacking current summaries; today's logical day needs no backfill. A subsequent observed content change queues its affected days regardless of age.
- Keep last good summaries while replacements are queued or failing. A group that loses every contribution after a successful reimport is removed without a provider call. A provider skip completes the target revision without inventing a new summary.

## Review Focus

- An unchanged historical archive on restart must not generate work (tasks 1–2).
- A file written during scan must be retried rather than checkpointed as complete (task 1).
- An active branch can remove yesterday's content while leaving today's untouched (task 2).
- A newer revision arriving during a provider call must not be overwritten by stale output (task 2).
- Local-only scanning must work and a remote outage must not block it (task 3).

---

### Task 1: Durable delta ingestion

**Files:** `src/db.ts`, `src/ingest.ts`, `src/ingest.test.ts`, `src/db.test.ts`.

**Interface:** Add `scanAndIngest(db: Database, sources: string[], exclude: string[], onChange: (change: SessionChange) => void): ScanStats`, with `ScanStats` fields `added`, `updated`, `unchanged` and `errors: string[]` (counts are numbers); `SessionChange` contains `sessionId: string`. Invoke `onChange` inside the transaction, after writing the new session/conversation and before recording the checkpoint. Existing CLI and sync callers migrate in task 3.

- [ ] Add tests: a second scan opens zero unchanged transcripts; appending to the same session updates one session rather than inserting a duplicate; a failed parse or a read whose file identity changes is retried; migration preserves existing entry IDs and regards unchanged stored conversation as unchanged on its first comparison.
- [ ] Run `bun test src/ingest.test.ts src/db.test.ts`; expect the new delta assertions to fail before implementation.
- [ ] Add a versioned migration for a checkpoint keyed by normalized absolute path, with file identity (`dev`, `ino`, size, mtime and ctime), parser revision, and associated session ID if present. Use file metadata from discovery; read and reparse only new or changed candidates. Check identity again before committing. Preserve exclusions and avoid following directory symlinks into cycles. Compare parsed metadata and projected conversation to the stored values; metadata-only or ignored-record changes must not dirty summary input. Do not let duplicate paths for the same session overwrite the canonical copy on every scan. Update only affected project aggregates. Commit transcript updates, callback effects, and checkpoint together. Cache stable empty files without erasing a prior transcript on a partial/truncated write.
- [ ] Rerun the scoped tests; expect all pass. Commit the task changes using the harness commit workflow.

### Task 2: Revision-aware summaries

**Files:** `src/db.ts`, `src/summarize.ts`, new `src/summary-queue.ts` and `src/summary-queue.test.ts`, existing `src/summarize.test.ts` and `tests/summarize.test.ts`.

**Interfaces:** `refreshSessionDays(db: Database, sessionId: string, dayStartHour: number, enqueue: boolean): void`; `enqueueBackfill(db: Database): number`; `runNextSummary(db: Database, config: SummaryConfig): Promise<boolean>` (`false` means no eligible job). Separate provider generation from the existing journal upsert so publication can be conditional.

- [ ] Add tests: changed text under the same session ID queues a replacement; unchanged logical-day text does not; branch switch removes the old day; no-provider calls for an empty group or a no-op scan; signed-out provider leaves the queue and last good summary intact; work resumes after reopen; obsolete in-flight output cannot publish; migration of an unchanged archive schedules zero historical jobs until backfill.
- [ ] Run `bun test src/summary-queue.test.ts src/summarize.test.ts tests/summarize.test.ts`; expect the new queue tests to fail.
- [ ] Persist per-session contributions and a durable row per `(project_id, logical_date)` with desired and processed revisions, due time, failure details and retry state. Seed contributions from stored conversations on migration without historical requests. Recompute only affected groups from old and new contributions. Use existing logical-day and subagent rules. Derive revisions from stable ordered contributions and effective summary settings; settings edits must not silently enqueue the archive. Debounce changed groups for 60 seconds. Run one provider call at a time outside SQLite transactions, then publish only if its revision still matches. Keep pending work durable without an in-memory-only claim. Persist transient retry backoff; pause on credential/config errors until recheck or manual retry. Reindex contributions when the logical-day boundary changes without automatically submitting historical groups.
- [ ] Rerun the scoped tests; expect all pass. Commit the task changes.

### Task 3: UI-controlled pipeline

**Files:** `src/sync.ts`, `src/index.ts`, `src/web/server.ts`, `src/web/views/settings.ts`, `src/web/views/projects.ts`, `src/sync.test.ts`, `src/web/server.test.ts`.

**Interfaces:** `SyncManager.runSync(): Promise<void>` is the single scan entry point; `SyncManager.getStatus()` exposes scan counts, queue counts, and provider errors. `POST /api/sync` starts or joins a scan; `GET /api/sync/status` is read-only; `POST /api/summarize/backfill` and `POST /api/summarize/retry` provide explicit controls.

- [ ] Add tests: startup and manual scan import a local-only source; a failed remote still imports local changes; overlapping scans coalesce; a project GET makes no provider calls; provider/model/effort settings round-trip; cross-origin writes and non-local Host headers are rejected.
- [ ] Add a fake-clock regression: with `auto_sync_interval = 0`, run one scan, assert no provider call before 60 seconds, advance to the deadline, and assert the summary publishes with no further scans or HTTP requests. Also advance through a persisted transient retry deadline and assert it runs without another scan.
- [ ] Run `bun test src/sync.test.ts src/web/server.test.ts`; expect the new pipeline assertions to fail.
- [ ] Give the summary worker its own one-shot timer for the earliest unblocked persisted debounce or retry deadline. Recompute and rearm it on startup, after queue writes, and after each job settles; drain eligible jobs serially and cancel the timer on shutdown. Never rely on the scan interval or browser polling to wake the worker.
- [ ] Scan local sources regardless of remote status; add successful remote caches to the same scan. Connect the transaction callback to day refresh and signal the summary worker after commit or on startup. Use one coordinator for manual and timer requests and do not overlap scans. Show pending/running/failed status, provider sign-in guidance, backfill and retry. Remove the view-triggered summary GET and its HTMX trigger. Bind explicitly to loopback, validate Host, and guard mutation requests against cross-origin submissions. Make bare invocation serve the notebook; retire direct ingest/summarize CLI paths rather than leave a competing writer.
- [ ] Rerun the scoped tests and `bun run typecheck`; expect all pass. In a browser smoke test, scan a fixture and observe status plus a new journal entry with a controlled summary provider. Commit the task changes.

### Task 4: Package and smoke-test the executable

**Files:** `package.json`, `src/index.ts`, `src/web/server.ts`, `src/web/views/layout.ts`, vendored HTMX and its license under `src/web/assets/`, `README.md`.

- [ ] Add a release smoke check: start the compiled executable outside the checkout with a temporary home; assert the journal, local HTMX, and iCal respond; assert **Scan Now** imports a fixture and missing Codex leaves a visible pending state rather than blocking browse or ingest.
- [ ] Run the smoke check against the prior build; expect the standalone asset or startup assertion to fail.
- [ ] Add `bun run build` using `bun build src/index.ts --compile --outfile dist/engineering-notebook`. Import HTMX as embedded text; serve it from the same origin. Open the system browser after successful bind; support `--no-open` and keep the local URL visible if the launcher fails. Reuse the configured port for the feed. Document the launch, scan, automatic summary, provider prerequisites and explicit backfill workflow.
- [ ] Run `bun run build` and rerun the smoke check against `dist/engineering-notebook`; expect pass without the source tree or Bun on runtime PATH. Smoke-test the actual compiled Codex and Claude paths on a host configured for each before releasing support for them. Commit the task changes.
