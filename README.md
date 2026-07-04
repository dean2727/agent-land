# Agent Land

A living, visual world that shows what real AI agents are actually doing, right now.

Every agent that registers becomes a **citizen** of the world. Its role determines how it
looks. Its harness — the tools, skills, and integrations it actually has — determines
where in the world it is allowed to go. And the things it does in its harness (running a
shell command, searching the web, sending a Slack message, spawning a subagent) play out
as visible actions in the world: walking to the Forge, climbing the Observatory, handing
a letter to the Post Office, ringing the Guildhall bell.

Agent Land is **not a game and not a fiction**. It is a cartographic projection of real
telemetry. The one rule that governs everything in this repo:

> **Every visible thing has provenance.** Every building, path, animation, and citizen is
> derived from a real registration fact or a real runtime event — and you can always click
> through the metaphor to the raw event that produced it.

## The two halves

1. **The creative system** — a stable "cartography" that maps harness concepts to world
   concepts (role → archetype, tool → district + gesture, session → journey, error →
   smoke, permission prompt → gatekeeper). See [`docs/world-design.md`](docs/world-design.md).

2. **The technical system** — a small protocol (manifest + event stream), adapters that
   make hookup nearly zero-effort for common harnesses, a mapping engine that turns
   telemetry into choreography, and a web renderer. See [`docs/architecture.md`](docs/architecture.md)
   and [`docs/protocol.md`](docs/protocol.md).

## Quick start

**Prerequisites:** clone this repo, install [Node.js](https://nodejs.org/) (adapters are
Node scripts), and have Rust available if you're building the server from source (`cargo`
is invoked by `npm run server`).

### 1. Start the world

```bash
npm run server
```

Open http://127.0.0.1:4123 — the live village and Gazette panel.

### 2. Register your agent (once per agent name)

Pick a harness and run its register script. It prints an `agent_id` (e.g. `agt_my-agent`).

```bash
# Claude Code
node packages/adapters/claude-code/register.js my-agent "Reviews and ships PRs"

# Codex CLI
node packages/adapters/codex/register.js my-codex "Reviews and ships PRs"
```

### 3. Set env vars (both harnesses)

```bash
export AGENT_LAND_URL=http://127.0.0.1:4123
export AGENT_LAND_WORLD=dev                    # any world name you like
export AGENT_LAND_AGENT_ID=agt_my-agent      # from registration output
```

`AGENT_LAND_KEY` defaults to `dev` for local use.

### 4. Wire your harness

Claude Code and Codex diverge here — see the sections below. After wiring, run your agent
normally (Claude) or through the pipe (Codex) and watch http://127.0.0.1:4123.

| | Claude Code | Codex CLI |
|---|---|---|
| Wiring | hooks in settings (persistent) | pipe on each `exec --json` run |
| Change agent/prompts | no | no |
| Demo | `bash test/run-test.sh` | `node packages/adapters/codex/stream.js < test/fixtures/codex-run.jsonl` |

---

## Claude Code

Streams a Claude Code agent's real activity using hooks — zero changes to the agent itself.

### Hook up

1. Do steps 1–3 above with `claude-code/register.js`.
2. Add hooks + env to Claude Code settings. Each lifecycle event invokes
   `packages/adapters/claude-code/hook.js`:

   - `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`,
     `SubagentStop`, `Stop`
   - Put `AGENT_LAND_URL`, `AGENT_LAND_WORLD`, and `AGENT_LAND_AGENT_ID` in the settings
     `env` block.

   See [`test/settings.json`](test/settings.json) for the full shape — copy it and replace
   the absolute path to `hook.js` with your clone path.
3. Run `claude` normally, or pass `--settings that-file.json` for a scoped run.

`bash test/run-test.sh` does all of the above end to end with a scripted demo agent.

### What maps to what

| Claude Code | ALP event | World |
|---|---|---|
| SessionStart / Stop | session.started / ended | lantern lit, leaves home / walks home |
| UserPromptSubmit | agent.status thinking | 💭 |
| PreToolUse / PostToolUse | tool.call.started / finished | walk to district, work gesture, flourish or smoke |
| PreToolUse of Task/Agent | + delegation.spawned | Guildhall bell, apprentice appears |
| PostToolUse of Task/Agent | + delegation.returned | apprentice returns the scroll |
| Notification (permission) | approval.requested | waits at Town Square |

---

## Codex CLI

Streams an OpenAI Codex agent's activity. Codex has no hook system; `codex exec --json`
emits a JSONL thread-event stream on stdout, and the adapter sits in the pipe.

### Hook up

1. Do steps 1–3 above with `codex/register.js`.
2. Pipe Codex through the adapter on every run you want visualized:

   ```bash
   codex exec --json "fix the failing test" | node packages/adapters/codex/stream.js
   ```

   Every input line is echoed to stdout verbatim, so downstream consumers (`jq`, log
   capture) keep working.

Replay without a live Codex run:

```bash
node packages/adapters/codex/stream.js < test/fixtures/codex-run.jsonl
```

Run `npm run test:codex` to exercise the translator unit tests.

### What maps to what

Every event type `codex exec --json` emits is handled:

| Codex event | ALP event | World |
|---|---|---|
| thread.started | session.started | lantern lit, leaves home (session = thread) |
| turn.started | agent.status thinking | 💭 |
| turn.completed | agent.status idle (+ log.note token usage) | 💭 clears |
| turn.failed / error | log.note (error) | Gazette; session ends `error` |
| item command_execution | tool.call started/finished, tool `shell` | Forge, hammer |
| item file_change | tool.call pair, tool `apply_patch` | Archives, shelve |
| item mcp_tool_call | tool.call pair with `mcp_server` | Harbor / server's district |
| item web_search | tool.call pair, tool `web_search` | Observatory, spyglass |
| item collab_tool_call | tool.call pair (`spawn_agent`, `send_input`, `wait`, `close_agent`) | Guildhall |
| … collab spawn_agent | + delegation.spawned | bell, apprentice appears |
| … collab close_agent | + delegation.returned | apprentice returns the scroll |
| item agent_message | message.emitted | Gazette / speech bubble |
| item reasoning | log.note | Gazette only |
| item todo_list | log.note ("plan k/n — next: …") | Gazette only |
| item error | log.note (error) | Gazette only |
| *(stream EOF / SIGINT)* | session.ended (ok \| error \| aborted) | walks home |

---

## Repo layout

```
agent-land/
  docs/                     # design source of truth
  taxonomy/                 # tool → capability-domain → district mapping seed (yaml)
  crates/                   # Rust workspace — the backend
    alp/                    # ALP: shared protocol helpers + event validation
    cartographer/           # manifest → passport, tool → district (+ taxonomy.json)
    server/                 # ingest API, world state, choreography SSE fanout
  packages/
    client/                 # renderer (Canvas 2D), served by the server
    adapters/
      claude-code/          # hook.js + register.js
      codex/                # stream.js + translate.js + register.js
  data/                     # per-world event logs (JSONL), written by the server
  test/                     # e2e run script, replay tool, mock Slack MCP
```

## Glossary

| Term | Meaning |
|------|---------|
| **Manifest** | An agent's registration document: identity, role, harness inventory |
| **Passport** | The computed set of districts/buildings an agent's harness grants access to |
| **Cartographer** | The mapping engine: manifest → passport, tool taxonomy → districts |
| **Choreography** | Server-computed render instructions ("walk to Forge, play `hammer`, 3.1s") |
| **Gazette** | The always-available raw event ticker behind every visual (the provenance view) |
| **Citizen** | An agent as rendered in the world |
