# Engineering Notebook

A CLI tool that ingests Claude Code, Codex, [Pi](https://pi.dev/), [omp](https://omp.sh/), and [Evener](https://github.com/prime-radiant-inc/evener) session transcripts, generates LLM-powered daily summaries, and serves a web UI for browsing your engineering journal.

Think of it as an automatic engineering diary — it watches your AI coding sessions and distills them into a searchable, browsable narrative of what you built, what problems you hit, and what decisions you made.

![Journal view — three-panel layout with date index, entry detail, and conversation transcript](docs/screenshots/journal-view.gif)

## How It Works

1. **Ingest** — Reads saved sessions and stores the human-readable conversation in SQLite, excluding tool output and reasoning.
2. **Summarize** — Groups sessions by date and project, then uses Codex or Claude to write concise engineering journal entries with headlines, summaries, topics, and open questions.
3. **Serve** — Runs a web server with a browsable UI: daily journal, project timelines, calendar/Gantt view, session transcripts, full-text search, and an iCal feed.

## Install

Requires [Bun](https://bun.sh) v1.1+.

```sh
git clone https://github.com/prime-radiant-inc/engineering-notebook.git
cd engineering-notebook
bun install
bun link  # makes `engineering-notebook` available globally
```

## Quick Start

```sh
# 1. Ingest sessions from the standard directories
engineering-notebook ingest

# 2. Sign in to Codex with ChatGPT and generate journal summaries
codex login
engineering-notebook summarize --all

# 3. Browse your journal
engineering-notebook serve
# Open http://localhost:3000
```

## Web UI

The web interface has several views:

- **Journal** — Three-panel layout: date index, entries for the selected date, and entry detail with full conversation transcripts. Entries include headlines, summaries, topic tags, and open questions.
- **Projects** — Browse all projects sorted by recency. Each project shows a timeline of journal entries with on-demand summarization for new sessions.
- **Calendar** — Week and month views with Gantt-style bars showing project activity across dates. Days link back to the journal view.
- **Search** — Full-text search across journal entries and conversation transcripts with highlighted results.
- **Settings** — Configure sources, exclusions, remote sources, summary instructions, auto-sync interval, and day start hour. Includes an iCal feed URL for subscribing in your calendar app.

| ![Calendar/Gantt view](docs/screenshots/calendar-view.gif) | ![Search with highlighted results](docs/screenshots/search-view.gif) |
|:---:|:---:|
| Calendar/Gantt view | Full-text search |

Each session transcript includes a command for resuming it in its original tool, with a copy button.

## Usage

### `engineering-notebook ingest`

Scan source directories and ingest session files into the database.

```sh
engineering-notebook ingest                    # scan default sources
engineering-notebook ingest --source ~/extra   # add an extra source directory
engineering-notebook ingest --force            # re-ingest already-processed sessions
```

### `engineering-notebook summarize`

Generate LLM summaries for ingested sessions.

Install the [Codex CLI](https://developers.openai.com/codex/cli) and sign in with `codex login` on the machine running the notebook. `codex login status` checks your saved login. No OpenAI API key is required with ChatGPT sign-in.

The same summary settings apply to the CLI, background sync, and web requests. Codex receives the selected transcript text and runs read-only without saving a Codex session. Choose a model and reasoning effort available to your account. Set `summary_provider` to `"claude"` to use Claude Code instead.

```sh
engineering-notebook summarize --all                      # summarize everything unsummarized
engineering-notebook summarize --date 2026-02-22          # summarize a specific date
engineering-notebook summarize --project myapp            # summarize a specific project
engineering-notebook summarize --date 2026-02-22 --project myapp  # both filters
```

### `engineering-notebook serve`

Start the web server.

```sh
engineering-notebook serve              # default port 3000
engineering-notebook serve --port 8080  # custom port
```

The server auto-syncs remote sources and re-ingests on a configurable interval (default: 60 seconds).

## Configuration

Config lives at `~/.config/engineering-notebook/config.json`:

```json
{
  "sources": [
    "~/.claude/projects", "~/.codex/sessions",
    "~/.pi/agent/sessions", "~/.omp/agent/sessions", "~/.local/state/evener/projects"
  ],
  "exclude": ["-private-tmp*", "*-skill-test-*"],
  "db_path": "~/.config/engineering-notebook/notebook.db",
  "port": 3000,
  "day_start_hour": 5,
  "summary_instructions": "",
  "summary_provider": "codex",
  "summary_model": "",
  "summary_reasoning_effort": "low",
  "remote_sources": [],
  "auto_sync_interval": 60
}
```

| Field                  | Description                                                                              | Default                                        |
| ---------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `sources`              | Directories to scan for session files                                                    | Standard directories shown above              |
| `exclude`              | Glob patterns for directories to skip                                                    | `["-private-tmp*", "*-skill-test-*"]`          |
| `db_path`              | SQLite database location                                                                 | `~/.config/engineering-notebook/notebook.db`   |
| `port`                 | Web server port                                                                          | `3000`                                         |
| `day_start_hour`       | Hour (0-23) when a "day" starts (for grouping late-night sessions with the previous day) | `5`                                            |
| `summary_instructions` | Custom instructions appended to the LLM summarization prompt                             | `""`                                           |
| `summary_provider`     | `codex` (ChatGPT sign-in) or `claude` (Claude Code login)                                  | `"codex"`                                      |
| `summary_model`        | Model ID; empty uses `gpt-6.1-sol` for Codex or Claude Haiku for Claude                    | `""`                                           |
| `summary_reasoning_effort` | Codex reasoning effort; model support varies (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`) | `"low"` |
| `remote_sources`       | SSH remote sources to sync before ingesting                                              | `[]`                                           |
| `auto_sync_interval`   | Seconds between auto-syncs when serving                                                  | `60`                                           |

Pi and omp imports follow the saved active branch. Evener imports its `.transcript.jsonl` v2 conversations, not provider API or event logs. If `XDG_STATE_HOME` is set, the default Evener path is `$XDG_STATE_HOME/evener/projects`. To import a custom session directory, add it to `sources` or pass `--source`. Existing customized source lists are preserved.

### Remote Sources

Sync session files from remote machines over SSH:

```json
{
  "remote_sources": [
    {
      "name": "workstation",
      "host": "work.local",
      "path": "~/.claude/projects",
      "enabled": true
    }
  ]
}
```

### iCal Feed

When the server is running, subscribe to the iCal feed at:

```
webcal://localhost:3000/api/calendar.ics
```

This creates calendar events for each journal entry, viewable in Apple Calendar, Google Calendar, Outlook, etc.

## Development

```sh
bun install
bun test          # run tests
bun src/index.ts  # run from source
```

## Tech Stack

- [Bun](https://bun.sh) — runtime, bundler, test runner, SQLite
- [Hono](https://hono.dev) — web framework
- [Codex CLI](https://developers.openai.com/codex/cli) or the Claude Agent SDK — LLM summarization
- [HTMX](https://htmx.org) — interactive web UI without a JS framework

## License

Apache 2.0 — see [LICENSE](LICENSE).
