// Agent Land server v0 — ingest + registry + world state + choreography fanout.
// Zero dependencies: plain node:http, SSE instead of WebSocket for the choreo
// stream (same contract as docs/protocol.md §3, different transport).
//
// Identity model: an AGENT is a registered identity (manifest, passport, one
// house). An EXECUTION of that agent (one session_id) is an EMBODIMENT — its
// own sprite in the world. Concurrent executions of the same agent are
// concurrent embodiments; apprentices belong to an embodiment, never to the
// agent, so parallel sessions can't cross-wire attribution.
//
//   POST /v1/worlds/:w/agents      register manifest → { agent_id, passport }
//   POST /v1/worlds/:w/events      batch ALP events
//   GET  /v1/worlds/:w/choreo      SSE: snapshot, then choreography instructions
//   GET  /v1/worlds/:w/events      recent raw events (Gazette)
//   GET  /health
//   GET  /*                        static client (packages/client)
import http from 'node:http';
import { readFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { validateEvent, agentIdFor } from '../protocol/alp.js';
import { loadTaxonomy, buildPassport, districtForTool } from '../cartographer/cartographer.js';

const PORT = Number(process.env.AGENT_LAND_PORT ?? 4123);
const EMBODIMENT_IDLE_MS = Number(process.env.AGENT_LAND_IDLE_MS ?? 10 * 60 * 1000);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.join(ROOT, '..', 'client');
const DATA_DIR = path.join(ROOT, 'data');
mkdirSync(DATA_DIR, { recursive: true });

const taxonomy = loadTaxonomy();
const worlds = new Map();

function getWorld(id) {
  if (!worlds.has(id)) {
    worlds.set(id, {
      id,
      agents: new Map(),       // agent_id → { manifest, passport, idx }
      embodiments: new Map(),  // sprite_id → { agent_id, session_id, ordinal, at, thinking, last_ts }
      sessionIndex: new Map(), // `${agent_id}|${session_id}` → sprite_id
      apprentices: new Map(),  // app_id → { parent: sprite_id, name, open }
      openCalls: new Map(),    // call key → { agent_id, session_id, sprite, tool, district, gesture, label, event_id }
      events: [],
      nextEventNum: 1,
      sse: new Set(),
    });
  }
  return worlds.get(id);
}

function broadcast(world, msg) {
  const line = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of world.sse) res.write(line);
}

function record(world, evt) {
  const id = `evt_${world.nextEventNum++}`;
  const stored = { id, received: new Date().toISOString(), ...evt };
  world.events.push(stored);
  if (world.events.length > 2000) world.events.splice(0, 500);
  appendFileSync(path.join(DATA_DIR, `events-${world.id}.jsonl`), JSON.stringify(stored) + '\n');
  return stored;
}

// Find-or-create the embodiment for (agent, session). If created, appends a
// spawn instruction to `out` so ordering stays inside the same batch.
function ensureEmbodiment(world, agent_id, session_id, out) {
  const sid = session_id ?? 'main';
  const key = `${agent_id}|${sid}`;
  let sprite = world.sessionIndex.get(key);
  if (sprite) {
    world.embodiments.get(sprite).last_ts = Date.now();
    return sprite;
  }
  const used = new Set([...world.embodiments.values()]
    .filter((e) => e.agent_id === agent_id).map((e) => e.ordinal));
  let ordinal = 1;
  while (used.has(ordinal)) ordinal++;
  sprite = `${agent_id}~${ordinal}`;
  world.embodiments.set(sprite, { agent_id, session_id: sid, ordinal, at: 'home', thinking: false, last_ts: Date.now() });
  world.sessionIndex.set(key, sprite);
  const name = world.agents.get(agent_id)?.manifest.name ?? agent_id;
  out.push({ action: 'spawn_embodiment', id: sprite, agent: agent_id, name, ordinal, session_id: sid });
  return sprite;
}

function closeEmbodiment(world, sprite, out) {
  const emb = world.embodiments.get(sprite);
  if (!emb) return;
  for (const [appId, a] of world.apprentices) {
    if (a.parent === sprite && a.open) {
      a.open = false;
      out.push({ action: 'despawn_apprentice', id: appId, status: 'aborted' });
    }
  }
  for (const [k, o] of world.openCalls) if (o.sprite === sprite) world.openCalls.delete(k);
  world.embodiments.delete(sprite);
  world.sessionIndex.delete(`${emb.agent_id}|${emb.session_id}`);
  out.push({ citizen: sprite, action: 'walk_to', target: 'home', duration_ms: 1400 });
  out.push({ action: 'despawn_embodiment', id: sprite });
}

// While a delegation (Task) is open, that embodiment is blocked — new tool
// calls belong to its newest open apprentice (see adapter README).
function activeSprite(world, embodiment) {
  let newest = null;
  for (const [id, a] of world.apprentices) {
    if (a.parent === embodiment && a.open) newest = id;
  }
  return newest ?? embodiment;
}

// The event → choreography fold (docs/architecture.md §3).
function choreograph(world, evt) {
  const { type, agent_id, payload = {} } = evt;
  if (!world.agents.has(agent_id)) return;
  const out = [];
  const emit = () => {
    if (out.length) broadcast(world, { instructions: out.map((i) => ({ ...i, provenance: [evt.id] })) });
  };

  // Gazette-only types never materialize an embodiment.
  if (type === 'message.emitted' || type === 'log.note' || !type.match(/^(session|agent|tool|approval|delegation)\./)) return;

  const sprite = ensureEmbodiment(world, agent_id, evt.session_id, out);
  const emb = world.embodiments.get(sprite);

  switch (type) {
    case 'session.started': {
      out.push({ citizen: sprite, action: 'state', state: 'awake' });
      out.push({ citizen: sprite, action: 'walk_to', target: 'town_square', duration_ms: 1200 });
      emb.at = 'town_square';
      break;
    }
    case 'session.ended': {
      closeEmbodiment(world, sprite, out);
      break;
    }
    case 'agent.status': {
      emb.thinking = payload.state === 'thinking';
      out.push({ citizen: sprite, action: 'state', state: payload.state, context_fill: payload.context_fill });
      break;
    }
    case 'tool.call.started': {
      const worker = activeSprite(world, sprite);
      const d = districtForTool(taxonomy, payload.tool, payload.mcp_server ?? null);
      const key = payload.call_id ?? `${sprite}:${payload.tool}:open`;
      world.openCalls.set(key, {
        agent_id, session_id: emb.session_id, sprite: worker, tool: payload.tool,
        district: d.district, gesture: d.gesture, label: payload.summary ?? payload.tool, event_id: evt.id,
      });
      if (worker === sprite) emb.at = d.district; // keep snapshots honest for late joiners
      out.push({ citizen: worker, action: 'walk_to', target: d.district, duration_ms: 900 });
      out.push({ citizen: worker, action: 'gesture', name: d.gesture, call: key,
        label: payload.summary ?? payload.tool, mcp_server: payload.mcp_server ?? null });
      break;
    }
    case 'tool.call.finished': {
      const key = payload.call_id && world.openCalls.has(payload.call_id)
        ? payload.call_id
        : [...world.openCalls.keys()].reverse().find((k) => {
            const o = world.openCalls.get(k);
            return o.agent_id === agent_id && o.session_id === emb.session_id && o.tool === payload.tool;
          });
      const open = key ? world.openCalls.get(key) : null;
      if (open) world.openCalls.delete(key);
      out.push({ citizen: open?.sprite ?? sprite, action: 'gesture_end', call: key ?? null,
        status: payload.status ?? 'ok' });
      break;
    }
    case 'delegation.spawned': {
      const appId = payload.child_agent_id ?? `app_${world.nextEventNum}`;
      world.apprentices.set(appId, { parent: sprite, name: payload.child_name ?? 'apprentice', open: true });
      out.push({ citizen: sprite, action: 'walk_to', target: 'guildhall', duration_ms: 900 });
      out.push({ citizen: sprite, action: 'effect', name: 'bell', at: 'guildhall' });
      out.push({ action: 'spawn_apprentice', id: appId, parent: sprite,
        name: payload.child_name ?? 'apprentice', inherits: !!payload.inherits_context });
      emb.at = 'guildhall';
      break;
    }
    case 'delegation.returned': {
      let appId = payload.child_agent_id ?? null;
      if (!appId || !world.apprentices.get(appId)?.open) {
        appId = [...world.apprentices.keys()].reverse()
          .find((id) => world.apprentices.get(id).parent === sprite && world.apprentices.get(id).open);
      }
      if (appId) {
        world.apprentices.get(appId).open = false;
        out.push({ action: 'despawn_apprentice', id: appId, status: payload.status ?? 'ok' });
        out.push({ citizen: sprite, action: 'effect', name: 'scroll', at: 'guildhall' });
      }
      break;
    }
    case 'approval.requested': {
      out.push({ citizen: sprite, action: 'walk_to', target: 'town_square', duration_ms: 900 });
      out.push({ citizen: sprite, action: 'gesture', name: 'wait', call: payload.request_id ?? 'approval',
        label: payload.summary ?? 'awaiting approval' });
      emb.at = 'town_square';
      break;
    }
    case 'approval.resolved': {
      out.push({ citizen: sprite, action: 'gesture_end', call: payload.request_id ?? 'approval',
        status: payload.decision === 'denied' ? 'denied' : 'ok' });
      break;
    }
  }
  emit();
}

// Embodiments whose emitter died without session.ended would haunt the world
// forever; close them honestly (synthesized event, marked as such) after idle.
setInterval(() => {
  for (const world of worlds.values()) {
    for (const [sprite, emb] of world.embodiments) {
      if (Date.now() - emb.last_ts > EMBODIMENT_IDLE_MS) {
        const evt = record(world, {
          alp: 1, type: 'session.ended', agent_id: emb.agent_id, session_id: emb.session_id,
          ts: new Date().toISOString(), payload: { outcome: 'timeout', synthesized: 'server-idle-timeout' },
        });
        broadcast(world, { event: evt });
        choreograph(world, evt);
      }
    }
  }
}, 60_000).unref();

function snapshot(world) {
  return {
    snapshot: {
      world: world.id,
      agents: [...world.agents.entries()].map(([id, a]) => ({
        id, name: a.manifest.name, role: a.manifest.role, model: a.manifest.model ?? null,
        idx: a.idx, passport: a.passport,
        active: [...world.embodiments.values()].filter((e) => e.agent_id === id).length,
      })),
      embodiments: [...world.embodiments.entries()].map(([sprite, e]) => ({
        id: sprite, agent: e.agent_id, ordinal: e.ordinal, at: e.at,
        thinking: e.thinking, session_id: e.session_id,
      })),
      apprentices: [...world.apprentices.entries()]
        .filter(([, a]) => a.open)
        .map(([id, a]) => ({ id, parent: a.parent, name: a.name })),
      open_calls: [...world.openCalls.entries()].map(([key, o]) => ({
        key, sprite: o.sprite, district: o.district, gesture: o.gesture, label: o.label,
      })),
      recent_events: world.events.slice(-150),
    },
  };
}

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data ? JSON.parse(data) : null;
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const m = url.pathname.match(/^\/v1\/worlds\/([a-z0-9_-]+)\/(agents|events|choreo)$/);

    if (url.pathname === '/health') return json(res, 200, { ok: true });

    if (m) {
      const world = getWorld(m[1]);
      const kind = m[2];

      if (kind === 'agents' && req.method === 'POST') {
        const manifest = await readBody(req);
        if (!manifest?.name) return json(res, 400, { error: 'manifest.name required' });
        const agent_id = agentIdFor(manifest.name);
        const passport = buildPassport(taxonomy, manifest);
        const existing = world.agents.get(agent_id);
        const idx = existing?.idx ?? world.agents.size;
        world.agents.set(agent_id, { manifest, passport, idx });
        broadcast(world, { registered: { id: agent_id, name: manifest.name, idx, passport } });
        return json(res, 201, { agent_id, agent_key: 'dev', passport });
      }

      if (kind === 'events' && req.method === 'POST') {
        const body = await readBody(req);
        const batch = Array.isArray(body) ? body : [body];
        const accepted = [];
        for (const raw of batch) {
          const problems = validateEvent(raw);
          if (problems.length) { accepted.push({ ok: false, problems }); continue; }
          const evt = record(world, raw);
          broadcast(world, { event: evt }); // Gazette feed
          choreograph(world, evt);
          accepted.push({ ok: true, id: evt.id });
        }
        return json(res, 200, { accepted });
      }

      if (kind === 'events' && req.method === 'GET') {
        const ids = url.searchParams.get('ids')?.split(',');
        const out = ids ? world.events.filter((e) => ids.includes(e.id)) : world.events.slice(-200);
        return json(res, 200, { events: out });
      }

      if (kind === 'choreo' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          'access-control-allow-origin': '*',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify(snapshot(world))}\n\n`);
        world.sse.add(res);
        req.on('close', () => world.sse.delete(res));
        return;
      }
    }

    // static client
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.join(CLIENT_DIR, path.normalize(file));
    if (full.startsWith(CLIENT_DIR) && existsSync(full)) {
      res.writeHead(200, { 'content-type': MIME[path.extname(full)] ?? 'application/octet-stream' });
      return res.end(readFileSync(full));
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: String(err?.message ?? err) });
  }
});

server.listen(PORT, () => console.log(`agent-land server → http://127.0.0.1:${PORT}`));
