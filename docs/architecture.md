# Architecture

The system is a pipeline from real harness activity to rendered world, with one narrow
protocol (ALP — see [`protocol.md`](protocol.md)) at the ingestion boundary and one
narrow choreography stream at the render boundary. Everything in between is server-side,
which keeps clients dumb and the mapping rules centrally evolvable.

```
 real agents                 Agent Land backend                      viewers
┌─────────────┐   ALP    ┌─────────┐   ┌──────────────┐   ┌────────┐   WS    ┌──────────┐
│ Claude Code ├─hooks──► │         │   │              │   │        ├───────► │          │
│ LangChain   ├─sdk────► │ Ingest  ├─► │ Cartographer ├─► │ World  │  choreo │ Renderer │
│ OTel traces ├─export─► │ (auth,  │   │ (manifest→   │   │ State  ├───────► │ (PixiJS) │
│ anything    ├─REST/WS► │ verify) │   │  passport,   │   │ (tick, │         │          │
└─────────────┘          └────┬────┘   │  event→      │   │ live+  │   ┌─────┴────┐
                              │        │  choreo)     │   │ replay)│   │ Gazette  │
                              ▼        └──────────────┘   └───┬────┘   │ (raw evt │
                         ┌─────────┐                          │        │  panel)  │
                         │ Event   │◄─────────────────────────┘        └──────────┘
                         │ Log (PG)│         replay reads
                         └─────────┘
```

## Components

### 1. Ingest service
- HTTPS endpoint for events (batched POST) + optional WebSocket for low-latency emitters.
- Authenticates with per-agent keys issued at registration; validates against ALP
  schemas; assigns server receive-time; forwards to the bus and appends to the event log.
- Tolerates the real world: out-of-order events (per-agent `seq` for reordering within a
  window), duplicate delivery (idempotency on `(agent_id, seq)`), missing `finished`
  events (server-side timeout closes the gesture with an "unknown outcome" state).

### 2. Registry
- CRUD for agents: accept Manifest → issue `agent_id` + secret key → store.
- Manifest updates re-run the Cartographer (an agent gaining a Slack tool visibly gains
  Post Office access — nice moment, worth a small animation).
- Multi-tenancy from day one **in the IDs only** (`world_id` scoping everything); actual
  auth/org features come in Phase 3. Cheap now, painful to retrofit.

### 3. Cartographer (mapping engine) — the heart of the product
Two pure functions, kept deterministic and unit-testable:

- **`manifest → Passport`**: classify each tool/skill/MCP server into a capability
  domain via the taxonomy (below); the Passport is the set of districts + equipment +
  archetype. Pure data out — no rendering concerns.
- **`event → Choreography`**: fold events into render instructions
  (`{citizen, action: walk_to|gesture|state, target, duration, provenance: [event_ids]}`).
  Stateless per event where possible; session-scoped state (where the citizen "is")
  lives in World State, not here.

**The taxonomy** (`taxonomy/*.yaml`) is versioned data, not code:
```yaml
domains:
  exec:      { district: forge,       gesture: hammer,   equipment: hammer }
  web:       { district: observatory, gesture: spyglass, equipment: spyglass }
  messaging: { district: post_office, gesture: letter,   equipment: mail_horn }
  # ...
rules:
  - match: { tool_name: [Bash, Shell, run_*, exec*] }        # exact + glob
    domain: exec
  - match: { mcp_server: [slack, gmail, discord] }
    domain: messaging
  - match: { description_keywords: [search, browse, fetch] } # weakest signal, last
    domain: web
default: workshop
```
Resolution order: explicit manifest hint → exact name → glob → MCP server identity →
description keywords → `workshop`. Unknown-tool classifications can optionally be
LLM-assisted **at registration time only** (never in the event hot path), cached into
the taxonomy as suggested rules for human review.

### 4. World State service
- Authoritative live state per world: where each citizen is, current gestures, queues,
  district load. A coarse tick (~4 Hz) is plenty; the renderer interpolates.
- Duration easing lives here: cap/ease real latencies into legible gesture times
  (200ms call still reads; 5-minute call shows a persistent working state, not a
  5-minute loop of identical hammering).
- **Replay is the same code path**: a replay session is World State fed from the event
  log at a time multiplier instead of from the live bus. This one decision keeps live
  and replay from ever diverging visually.

### 5. Renderer (web client)
- **PixiJS, 2D isometric pixel art.** Recommended over 3D: readable at fleet scale,
  cheap to produce consistent assets for (including generated sprite sheets), charming
  by default, runs everywhere including embeds. Phaser is the fallback if we want more
  engine batteries; 3D (three.js) only if the product later demands camera freedom.
- Dumb by design: draws choreography, never interprets raw events. All meaning is
  server-side so mapping improvements never require client releases.
- The **Gazette panel** renders raw events for any selected entity via the provenance
  ids carried on every choreography instruction.

### 6. Adapters — the "easy hookup" story (this is where adoption lives)
Priority order:

1. **Claude Code adapter (Phase 1).** An installer (`npx agent-land connect claude-code`)
   that: infers a draft Manifest from the environment (available tools, skills, MCP
   servers), registers it, and writes hook config — `SessionStart`, `PreToolUse`,
   `PostToolUse`, `Stop` → tiny script that POSTs ALP events. **Zero changes to the
   agent itself.** Also the perfect dogfood: the first citizen is the agent building
   the world.
2. **JS/Python SDKs (Phase 3).** `agentland.register(manifest)` + either explicit
   `emit()` or middleware/callback integrations for the common frameworks (Claude Agent
   SDK, LangChain callbacks, OpenAI Agents SDK hooks).
3. **OpenTelemetry adapter (Phase 3).** A collector exporter mapping OTel GenAI
   semantic-convention spans → ALP events, for teams who already emit traces. ALP stays
   deliberately close to those conventions to keep this adapter thin.
4. **Raw REST/WS** — always available; the other three are conveniences over it.

## Privacy & trust (required for real-world hookup)

- Emitters choose a **detail level** per agent, enforced at the SDK/adapter before
  anything leaves the machine:
  - `silhouette` — tool names, timing, outcomes only. No arguments, no content.
  - `summary` (default) — plus short redacted summaries ("npm test", "read 3 files").
  - `full` — payload excerpts, for self-hosted/trusted worlds.
- The world is fully legible at `silhouette`: journeys, districts, errors, delegation
  all work with zero content. This is a design constraint on the cartography, not an
  afterthought — it's why the metaphor maps *shapes* of work, not contents.
- Worlds are private by default; sharing/embedding is explicit.

## Storage

- **Postgres**: registry (agents, manifests, keys), append-only event log
  (partitioned by world + day), taxonomy versions.
- **Redis** (or in-process for Phase 0–1): live world state, pub/sub fanout.
- Event log is the single source of truth; live state is always reconstructible.

## Stack (as built)

- **Backend: Rust workspace** (`crates/`) — `alp` (protocol helpers), `cartographer`
  (taxonomy → passport/district mapping, taxonomy.json embedded at compile time),
  `server` (axum + tokio; SSE for the choreography stream). Typed world state,
  deterministic choreography fold, unit-tested without HTTP.
- **Client: plain Canvas 2D** (`packages/client`) — dumb by design, draws choreography
  and the Gazette; served statically by the Rust server, no build step.
- **Adapters: Node** (`packages/adapters/claude-code`) — hooks must start fast and run
  anywhere with zero build step, so the emitter side stays script-land. Adapters speak
  plain HTTP to the server; nothing links against the Rust code.
- **Storage: JSONL event logs** (`data/events-<world>.jsonl`) + in-memory live state;
  Postgres/Redis remain the Phase-2+ upgrade path described above.
