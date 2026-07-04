# World Design — the Cartography

This document defines how harness reality maps onto the world. The mapping is a **fixed
vocabulary**, not per-agent improvisation: two different agents with `Bash` tools both
walk to the same Forge, so a viewer who learns the world once can read *any* agent at a
glance. Legibility beats novelty everywhere in this doc.

Design invariants:

1. **Provenance.** Nothing decorative pretends to be data. Every visual is derived from a
   manifest fact or a runtime event, and clicking it opens the Gazette (raw events).
2. **Legibility at a glance.** A viewer should answer "who is busy, doing what kind of
   work, and is anything wrong?" within five seconds of looking at the world.
3. **Graceful ignorance.** Unknown tools and harnesses still render (in a generic
   Workshop district) — the world never errors on an agent it half-understands.
4. **The metaphor never lies.** If we can't know something (e.g. an adapter doesn't report
   token usage), we show nothing rather than invent it.

---

## 1. Agents are citizens

### Identity vs. execution: houses and embodiments

An **agent** (a registered manifest) is an *identity*: one house, one name, one
archetype, one passport. In real products one agent identity runs **many concurrent
executions** — so an execution (one `session_id`) is rendered as an **embodiment**: a
sprite that steps out of the agent's house, does its journey, and dissolves back into
the house when the session ends.

- Zero executions → the **resident** sleeps at home (the identity is visible but idle).
- One execution → indistinguishable from "the citizen at work" (no extra decoration).
- N executions → N identical siblings walking the world, each with a small **ordinal
  badge** (②, ③…), and a `×N` counter over the house door. District load and Gazette
  labels (`name·2`) stay per-execution.
- Apprentices (subagents) belong to an **embodiment**, never to the agent — parallel
  sessions cannot cross-wire delegation attribution.

### Role → archetype (the silhouette)

The manifest's `role` maps to one of a small set of visual archetypes. The archetype sets
the citizen's silhouette, outfit, and idle animation — it's the "profession costume."

| Role family | Archetype | Visual notes |
|---|---|---|
| Coding / building / shipping | **Smith** | apron, tool belt, soot marks after heavy Forge use |
| Research / retrieval / summarization | **Scholar** | robe, satchel of scrolls, reading idle |
| Support / conversational / concierge | **Innkeeper** | welcoming stance, stands near Town Square |
| Ops / monitoring / on-call | **Watch-keeper** | lantern pole, patrol idle along the walls |
| Data analysis / pipelines | **Alchemist** | vials, stains, works near the Vault |
| Scheduling / automation / cron | **Clockwright** | keys and gears, lives by the Clocktower |
| Orchestration / manager-of-agents | **Foreman** | horn (for summoning), clipboard, taller hat |
| Unknown / other | **Traveler** | plain cloak — deliberately generic, never wrong |

Archetype is inferred from the role text by the Cartographer, but the manifest can pin it
explicitly (`archetype_hint`). Inference must be conservative: when unsure → Traveler.

### Harness → equipment (the details)

- **Tools** render as belt/back equipment, drawn from the same taxonomy that assigns
  districts (a hammer for exec tools, a spyglass for web tools, a mail horn for
  messaging). Max ~4 visible items — pick the most-used; the rest live in the tooltip.
- **Skills** render as **guild ribbons** pinned to the citizen (small colored strips).
  Skills are learned procedures, so they read as certifications, not objects.
- **Model** renders as the citizen's **lantern color** (a family/tier palette, e.g. warm
  gold for frontier models, silver for small/fast ones). Deliberately subtle — capability
  tier shouldn't dominate identity.
- **Context window fill** (when reported) is the citizen's **backpack**: it visibly
  swells as context grows. Compaction = the citizen stops at a campfire and condenses
  the pack into a small journal. This is one of the most honest, useful signals we can
  show — make it readable.

### State at a glance

| Harness state | World state |
|---|---|
| No active session | Citizen at home, lights dim, asleep idle |
| Session started | Lantern lights; citizen steps out the front door |
| Waiting on LLM inference | "Thinking" idle: pacing, thought-bubble shimmer |
| Executing a tool | At the relevant building, playing that building's work gesture |
| Waiting on human (approval / question) | Standing in **Town Square** under the Question Post, tapping foot |
| Error | Puff of smoke at the citizen + red stamp in the Gazette |
| Rate-limited / queued | Visibly waiting in line outside the target building |
| Session ended | Walks home; door closes; lantern out |

---

## 2. Places are capabilities

The world is a village of **districts**, each corresponding to a capability domain.
An agent's Passport — computed from its manifest at registration — determines which
districts it can enter. **The world is the agent's capability map made walkable.**

| District | Capability domain | Work gesture (tool call animation) |
|---|---|---|
| **The Forge** | code execution, shells, builds, tests | hammering; sparks per command, smoke on nonzero exit |
| **The Archives** | file read/write, document stores, RAG corpora | pulling ledgers from shelves; shelving new ones on write |
| **The Observatory** | web search & fetch (looking *outside* the world) | climbing the tower, extending the spyglass |
| **The Harbor** | external APIs & integrations; **each MCP server is a docked ship** with its name on the hull | rowing out to the ship, exchanging crates |
| **The Post Office** | messaging: Slack, email, notifications | handing over letters; a pigeon departs per message sent |
| **The Vault** | databases, structured stores | descending the stairs; heavy door, ledger stamps |
| **The Clocktower** | schedulers, cron, timers | winding a mechanism; bell strikes when a schedule fires |
| **The Guildhall** | agent-to-agent: subagent spawning, delegation | ringing the bell; an **apprentice sprite** emerges |
| **Town Square** | human-in-the-loop: approvals, questions, handoffs | waiting at the Question Post until the human answers |
| **The Gates** | permissions & auth boundaries | gatekeeper waves through — or **crosses spears** on denial |
| **The Workshop** | anything unclassified (graceful-ignorance district) | generic tinkering |

Notes:

- **The Gates are drawn on the paths between districts.** A permission prompt is
  literally the gatekeeper stopping the citizen mid-journey; denial turns them around.
  This makes safety boundaries — usually invisible plumbing — one of the most vivid
  things in the world, which is exactly right.
- **Subagents** are apprentice sprites: smaller, spawned at the Guildhall, they make
  their own journeys through the districts *their* harness permits, then return and hand
  the parent a scroll (the result). Nested delegation nests visibly. A `fork`-style
  subagent that inherits context wears the parent's colors.
- **District load is ambient truth**: a Forge with five smiths hammering glows hotter
  and smokes more. World-level activity becomes weather you can read from a distance —
  without any invented data.

## 3. Actions are journeys

A tool call is a three-beat sequence, choreographed by the server from the start/finish
event pair:

```
tool.call.started   →  walk to the district's building (brief, stylized — not literal
                       transit time), enter or begin the work gesture
(duration)          →  gesture loops; real latency = real gesture time, capped and
                       eased so a 200ms call still reads and a 5-minute call doesn't bore
tool.call.finished  →  ok: a completion flourish (sparks settle, pigeon away, stamp)
                       error: smoke + red Gazette entry; retries visibly re-enter
```

A **session** is a journey chain: leave home → visit districts in event order → return
home. Because journeys are choreographed from real event sequences, *the shape of an
agent's workday is visible*: a research agent traces Observatory–Archives loops; a
release bot beats a path between Forge and Harbor. Frequently-traveled routes wear
visible **desire paths** into the grass over time — the agent's actual behavioral
pattern, accumulated honestly from history.

## 4. Time: live and replay

- **Live mode** renders choreography as it streams, delayed only by ingest latency.
- **Replay mode** scrubs any time range from the event log through the same
  choreography pipeline — same world, same rules, at 1×–64×. A day of an agent fleet
  replayed at 32× is both a debugging tool and the product's best demo.
- **The Gazette** is always one click away: select any citizen, building, or past
  puff of smoke and see the exact raw events behind it. The metaphor is a lens,
  never a wall.

## 5. What we deliberately do NOT map (v1)

- **Token costs / billing** — worth showing eventually (market stalls? coin purses?),
  but only once the core verbs are legible. Parked.
- **Agent "emotions."** Citizens have states, not moods. Inventing affect would break
  invariant 4 (the metaphor never lies).
- **Free-form world layout per agent.** Districts are global and fixed per world; the
  per-agent variation is the Passport (access) and desire paths (history), not geography.
  Shared geography is what makes the world readable across agents.
