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
   make hookup nearly zero-effort for common harnesses (Claude Code hooks first), a
   mapping engine that turns telemetry into choreography, and a web renderer.
   See [`docs/architecture.md`](docs/architecture.md) and [`docs/protocol.md`](docs/protocol.md).

## How an agent joins the world

```
1. Register    →  POST a Manifest (who I am, what my harness contains)
                  ← receive an agent key + a Passport (the territory you may walk)
2. Live        →  stream Events (session started, tool call, delegation, error…)
                  ← the world renders you working, in real time
3. Look        →  anyone watching can click your citizen and read the raw events
```

For a Claude Code agent, step 1–2 is a one-line installer that writes hook config —
no agent code changes at all.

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
      claude-code/          # hooks-based adapter (Node, zero agent changes)
  data/                     # per-world event logs (JSONL), written by the server
  test/                     # e2e run script, replay tool, mock Slack MCP
```

Run it: `npm run server` (alias for `cargo run -p agent-land-server`) →
http://127.0.0.1:4123, then `bash test/run-test.sh` to stream a real Claude Code
run into the world.

## Roadmap

| Phase | Goal | Proves |
|-------|------|--------|
| 0 | Protocol schemas + a recorded session replayed into a static village render | The whole loop, end to end, with no live infrastructure |
| 1 | Claude Code hooks adapter → watch your own session live | Zero-effort hookup; the first citizen of Agent Land is the agent building it |
| 2 | Registration service, multi-agent world, persistence, replay scrubber | Many citizens, history, shareable moments |
| 3 | Public SDKs (JS/Python), OpenTelemetry GenAI adapter, embeddable world view | Anyone can hook any harness in |

## Glossary

| Term | Meaning |
|------|---------|
| **Manifest** | An agent's registration document: identity, role, harness inventory |
| **Passport** | The computed set of districts/buildings an agent's harness grants access to |
| **Cartographer** | The mapping engine: manifest → passport, tool taxonomy → districts |
| **Choreography** | Server-computed render instructions ("walk to Forge, play `hammer`, 3.1s") |
| **Gazette** | The always-available raw event ticker behind every visual (the provenance view) |
| **Citizen** | An agent as rendered in the world |
