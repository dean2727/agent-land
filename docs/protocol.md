# ALP — the Agent Land Protocol (v1 draft)

Two artifacts, deliberately minimal: a **Manifest** (registration, changes rarely) and
an **Event stream** (runtime, high volume). Everything else in the system is derived.
ALP stays semantically close to OpenTelemetry GenAI span conventions so the OTel
adapter remains thin.

## 1. Manifest

`POST /v1/worlds/{world_id}/agents` → `201 { agent_id, agent_key, passport }`

```jsonc
{
  "alp": 1,
  "name": "release-bot",                    // unique within world
  "role": "Cuts, tests, and ships releases for the platform team",
  "archetype_hint": "smith",                // optional; else inferred from role
  "model": "claude-fable-5",                // optional; drives lantern color
  "harness": {
    "kind": "claude-code",                  // claude-code | claude-agent-sdk | langchain | custom…
    "tools": [
      { "name": "Bash", "description": "Executes shell commands" },
      { "name": "Read" }, { "name": "Edit" }, { "name": "WebSearch" }
    ],
    "skills": ["code-review", "verify"],
    "mcp_servers": [
      { "name": "github", "tools": ["create_pr", "merge_pr"] },
      { "name": "slack",  "tools": ["send_message"] }
    ]
  },
  "detail_level": "summary"                 // silhouette | summary | full
}
```

The response's `passport` echoes back the computed mapping (districts, archetype,
equipment) so the emitter can display/verify how it will appear. Re-`PUT`ing the
manifest re-runs the Cartographer.

## 2. Events

`POST /v1/worlds/{world_id}/events` (batch array, `Authorization: Bearer <agent_key>`)
or the same payloads over WebSocket.

`session_id` identifies one **execution** of the agent. It is how the world supports
concurrency: each distinct `session_id` materializes its own embodiment (sprite), so an
agent with three simultaneous runs renders as three citizens from the same house.
Emitters MUST send a stable `session_id` per execution; events without one collapse
into a single default embodiment (`"main"`), which is only acceptable for agents that
genuinely never run concurrently.

**Envelope** (every event):

```jsonc
{
  "alp": 1,
  "type": "tool.call.started",
  "agent_id": "agt_9f2c",
  "session_id": "ses_ab12",
  "seq": 41,                      // per-agent monotonic; idempotency + ordering
  "ts": "2026-07-03T21:04:11.302Z",
  "payload": { /* type-specific */ }
}
```

**Event types (v1):**

| Type | Payload essentials | World effect |
|---|---|---|
| `session.started` | `trigger?` (human \| schedule \| agent) | lantern lights, citizen leaves home |
| `session.ended` | `outcome?` (ok \| error \| aborted) | walks home, lantern out |
| `agent.status` | `state` (thinking \| idle), `context_fill?` (0–1) | thinking idle; backpack size |
| `tool.call.started` | `call_id`, `tool`, `mcp_server?`, `summary?` | walk to district, begin gesture |
| `tool.call.finished` | `call_id`, `status` (ok \| error \| denied \| timeout), `summary?` | flourish / smoke / Gates spear-cross |
| `approval.requested` | `request_id`, `summary?` | wait at Town Square Question Post |
| `approval.resolved` | `request_id`, `decision` (approved \| denied) | resume journey or turn back |
| `delegation.spawned` | `child_agent_id?`, `child_name`, `inherits_context?` | Guildhall bell, apprentice appears |
| `delegation.returned` | `child_name`, `status`, `summary?` | apprentice hands over the scroll |
| `message.emitted` | `summary` | speech bubble (respects detail level) |
| `log.note` | `summary`, `level?` | Gazette-only; no world effect |

Rules:

- `summary` fields are optional everywhere — the world must be fully legible without
  them (`silhouette` mode is just "never send summaries").
- Unknown `type` or unknown fields: accepted, logged to the Gazette, no world effect.
  Emitters may run ahead of renderers.
- A `started` with no `finished` within the server timeout closes as
  `status: "unknown"` (gesture ends with a shrug, honestly rendered as such).
- Duplicate `(agent_id, seq)` is dropped; small out-of-order windows are reordered
  server-side.

## 3. Choreography stream (server → renderer)

Not part of ALP proper, but the mirror contract. Renderers subscribe per world:
`GET /v1/worlds/{world_id}/choreo` (WebSocket).

```jsonc
{
  "tick": 88214,
  "instructions": [
    { "citizen": "agt_9f2c", "action": "walk_to", "target": "forge",
      "duration_ms": 900, "provenance": ["evt_5521"] },
    { "citizen": "agt_9f2c", "action": "gesture", "name": "hammer",
      "duration_ms": 3100, "provenance": ["evt_5521", "evt_5522"] }
  ]
}
```

Every instruction carries `provenance` event ids — the Gazette resolves them via
`GET /v1/worlds/{world_id}/events?ids=…`. This is the mechanism behind the
"every visible thing has provenance" invariant, so it is not optional.

## 4. Versioning

- `alp` integer on every artifact; additive changes within a version, breaking changes
  bump it. Server accepts N and N−1.
- The taxonomy version used to compute a Passport is stored on the Passport, so
  taxonomy evolution never silently re-writes history in replays.
