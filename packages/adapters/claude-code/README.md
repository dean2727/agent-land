# Claude Code → Agent Land adapter

Streams a Claude Code agent's real activity into Agent Land using hooks — zero changes
to the agent itself.

## Hook up an agent

1. Start the world server: `npm run server` → http://127.0.0.1:4123
2. Register the citizen:
   ```
   node packages/adapters/claude-code/register.js my-agent "Reviews and ships PRs"
   ```
3. Add hooks + env to the agent's settings (see `test/settings.json` for the full
   shape — `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
   `Notification`, `SubagentStop`, `Stop`, each invoking `hook.js`, plus
   `AGENT_LAND_URL` / `AGENT_LAND_WORLD` / `AGENT_LAND_AGENT_ID` in `env`).
   Then run `claude` normally — or pass `--settings that-file.json` for a scoped run.

`test/run-test.sh` does all three steps end to end with a scripted demo agent.

## What maps to what

| Claude Code | ALP event | World |
|---|---|---|
| SessionStart / Stop | session.started / ended | lantern lit, leaves home / walks home |
| UserPromptSubmit | agent.status thinking | 💭 |
| PreToolUse / PostToolUse | tool.call.started / finished | walk to district, work gesture, flourish or smoke |
| PreToolUse of Task/Agent | + delegation.spawned | Guildhall bell, apprentice appears |
| PostToolUse of Task/Agent | + delegation.returned | apprentice returns the scroll |
| Notification (permission) | approval.requested | waits at Town Square |

## Honest limitations (v0)

- **Concurrent executions are supported** — hooks send `session_id`, and each session
  renders as its own embodiment of the agent, so several simultaneous `claude` runs
  of the same registered agent display side by side (with ordinal badges).
- **Subagent attribution is inferred.** Hooks fire in the parent session for subagent
  tool calls, so the server attributes calls made while a delegation is open to the
  newest open apprentice *of that session*. Correct when one subagent runs at a time
  per session; parallel subagents within one session will blur together until hooks
  expose an agent identifier.
- The hook never blocks the agent: 1.5s POST timeout, always exits 0. If the server
  is down, events are silently dropped (no queueing yet).
- `Stop` is treated as session end, which fits headless `-p` runs; in interactive
  sessions it fires per response turn, so long conversations look like many short
  sessions until we key off `SessionEnd` quality signals.
