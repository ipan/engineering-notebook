# Engineering Notebook

Engineering Notebook watches Claude Code, Codex, [Pi](https://pi.dev/), [omp](https://omp.sh/), and [Evener](https://github.com/prime-radiant-inc/evener) session transcripts, then builds a searchable engineering journal.

![Journal view — three-panel layout with date index, entry detail, and conversation transcript](docs/screenshots/journal-view.gif)

## How It Works

1. **Scan** — The notebook checks configured local and remote sources. It parses only new or changed files and updates existing sessions when transcripts are appended or their active branch changes.
2. **Summarize** — Changed project/day entries are queued automatically after a 60-second quiet period. The queue survives restarts. Existing summaries stay visible while updates are pending or fail.
3. **Browse** — Use the local web UI for daily entries, projects, calendar, transcripts, search, settings, and an iCal feed.

Old archives are not summarized automatically. Use **Backfill History** in Settings when you want to generate missing entries for previously imported sessions.

## Build

Building requires [Bun](https://bun.sh) 1.1 or later. The standalone executable includes Bun and the notebook UI:

```sh
git clone https://github.com/prime-radiant-inc/engineering-notebook.git
cd engineering-notebook
bun install
bun run build
```

Run `dist/engineering-notebook`; it starts the loopback-only notebook and opens your browser. Add `--no-open` to keep it in the terminal without opening a browser. You do not need Bun to run the compiled executable.

## First Run

For automatic summaries using ChatGPT sign-in, install the [Codex CLI](https://developers.openai.com/codex/cli) and sign in once:

```sh
codex login
dist/engineering-notebook
```

In the notebook, open **Settings**, check the session source directories, then choose **Scan Now**. Changed project/day entries are summarized automatically after the quiet period. Codex receives transcript text and runs read-only without saving a Codex session; an OpenAI API key is not required with ChatGPT sign-in.

Claude is also selectable in Settings. It requires Claude Code and its existing login. Remote sources require SSH and rsync.

## Web UI

- **Journal** — Browse dates, summaries, and full conversation transcripts.
- **Projects** — Browse project timelines; opening a page does not trigger a model request.
- **Calendar** — Week and month views with Gantt-style activity bars.
- **Search** — Full-text search across summaries and transcripts.
- **Settings** — Configure sources, exclusions, remote sources, summary provider/model/effort, summary instructions, and scan interval. Scan status shows queued and failed summaries.

Each transcript includes a command for resuming the session in its original tool.

| ![Calendar/Gantt view](docs/screenshots/calendar-view.gif) | ![Search with highlighted results](docs/screenshots/search-view.gif) |
|:---:|:---:|
| Calendar/Gantt view | Full-text search |

## Configuration

Configuration is stored at `~/.config/engineering-notebook/config.json`:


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
| `auto_sync_interval`   | Minutes between scans while the notebook is running (0 disables scheduled scans)                 | `60` |

Pi and omp imports follow the saved active branch. Evener imports its `.transcript.jsonl` v2 conversations, not provider API or event logs. If `XDG_STATE_HOME` is set, the default Evener path is `$XDG_STATE_HOME/evener/projects`. Add custom session directories in Settings. Customized source lists are preserved.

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
bun run typecheck
bun run build     # standalone executable
bun src/index.ts  # run the notebook from source
```

## Tech Stack

- [Bun](https://bun.sh) — runtime, bundler, test runner, SQLite
- [Hono](https://hono.dev) — web framework
- [Codex CLI](https://developers.openai.com/codex/cli) or the Claude Agent SDK — LLM summarization
- [HTMX](https://htmx.org) — interactive web UI without a JS framework

## License

Apache 2.0 — see [LICENSE](LICENSE).
