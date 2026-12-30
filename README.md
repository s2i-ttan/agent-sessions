# Agent Sessions

A local service that shows all your **Claude Code**, **Codex**, **Pi**, and **Agy** sessions. The homepage maps projects to agents using up to 50 recent sessions per agent. Open **Session index** for the full timeline, sorted by time and filterable by agent or project.

The web service listens on `http://127.0.0.1:4789` and indexes local files. Only connect trusted MCP clients: they can read your sessions.

## Quick Start

On macOS, run this in Terminal to install or update:

```bash
curl -fsSL https://raw.githubusercontent.com/s2i-ttan/agent-sessions/main/install.sh | bash
```

Open [Agent Sessions](http://127.0.0.1:4789). The service starts now and at login. No Git, GitHub account, or `sudo` is needed.

The [installer](install.sh) downloads `main` to `~/.local/share/agent-sessions/app`. It uses Node.js 24+ if available. Otherwise it downloads Node.js 24 from nodejs.org, checks its SHA-256 checksum, and installs it under `app/bin` without changing your system. Updates replace the app folder, not your databases. If you previously installed from a clone, the login service will switch to this copy.

Stop the service and disable login startup without deleting your data:

```bash
bash ~/.local/share/agent-sessions/app/scripts/uninstall-launchd.sh
```

The project picker shows each folder’s total reported tokens. Open a session to see that folder’s per-model counts under **Project token usage**. Counts cover all time and all agents in that folder, include cache tokens, and exclude unreported usage. They are not billing estimates.

## Run from source

With Node.js 24+ and Git, run manually instead of using the background service:

```bash
git clone https://github.com/s2i-ttan/agent-sessions.git
cd agent-sessions
npm start
```

Run tests:

```bash
npm test
```

## Background Service (macOS `launchd`)

Install and start on login:

```bash
bash scripts/install-launchd.sh
```

Stop and remove:

```bash
bash scripts/uninstall-launchd.sh
```

Logs are saved to:
- `~/Library/Logs/agent-sessions.log`
- `~/Library/Logs/agent-sessions.err.log`

## Where Sessions Are Read From (Read-Only)

- **Claude Code**: `~/.claude/projects/*/*.jsonl`
- **Codex**: `~/.codex/sessions/YYYY/MM/DD/*.jsonl` and `~/.codex/archived_sessions/`
- **Pi**: `~/.pi/agent/sessions/*/*.jsonl`
- **Agy**: `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`

The SQLite search index is stored at `~/.local/share/agent-sessions/index.db`.

## Cross-Agent Sharing (MCP Server)

You can let any coding agent search and read past chats from the other three agents using the built-in MCP server (`src/mcp.ts`).

It exposes these read-only tools:
- `list_sessions`
- `search_sessions` finds sessions that contain all space-separated terms in any order, such as `搜索 MCP`. Whole-word matches rank above partial matches. For a single one- or two-character English word, partial matches appear only if no whole word matches the filters.
- `search_messages`: search a single Pi session by `id` and literal `query`, including tool output before compaction. Pass a match's `entryId`, `olderEntryId` or `newerEntryId` as `entryId` instead of `query` for a 6,000-character page of that message. Continue either mode with `offset: nextOffset`. Only text on the last saved branch is returned, with context edits applied.
- `read_session`
- `find_prompts`
- `find_sessions_by_file`
- `get_project_context`
- `get_usage_summary`

Replace `/path/to/agent-sessions` with the absolute path of the clone or the installed `app` folder. If the client cannot find `node`, use the path from `command -v node` or the installed `app/bin/node`.

### Claude Code / Agy (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "agent-sessions": {
      "command": "node",
      "args": ["/path/to/agent-sessions/src/mcp.ts"]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.agent-sessions]
command = "node"
args = ["/path/to/agent-sessions/src/mcp.ts"]
```
