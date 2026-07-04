// Agent Land renderer v0 — Canvas 2D village. Dumb by design: draws
// choreography instructions from the server, never interprets raw events.
//
// Sprite kinds: 'resident' (registered agent, drawn asleep at home only while
// it has zero live executions), 'embodiment' (one per running session; badge
// shows the ordinal when an agent runs concurrently), 'apprentice' (subagent,
// attached to one embodiment).
const canvas = document.getElementById('world');
const ctx = canvas.getContext('2d');
const W = canvas.width, H = canvas.height;

const DISTRICTS = {
  observatory: { x: 150, y: 150, name: 'Observatory', icon: '🔭', color: '#5b6ea8' },
  clocktower:  { x: 340, y: 115, name: 'Clocktower',  icon: '🕰️', color: '#8a7a5c' },
  post_office: { x: 565, y: 125, name: 'Post Office', icon: '✉️', color: '#b06a6a' },
  vault:       { x: 790, y: 140, name: 'Vault',       icon: '🗝️', color: '#6d6d80' },
  guildhall:   { x: 965, y: 250, name: 'Guildhall',   icon: '🔔', color: '#7a5ca8' },
  archives:    { x: 175, y: 370, name: 'Archives',    icon: '📜', color: '#a8905c' },
  town_square: { x: 585, y: 405, name: 'Town Square', icon: '⛲', color: '#5c8aa8' },
  workshop:    { x: 930, y: 450, name: 'Workshop',    icon: '🛠️', color: '#6f7f6a' },
  forge:       { x: 300, y: 600, name: 'The Forge',   icon: '🔥', color: '#b0563e' },
  harbor:      { x: 1030, y: 645, name: 'Harbor',     icon: '⚓', color: '#3e6e8a' },
};
const HOME_ROW = { y: 745, x0: 430, dx: 95 };

const ARCH_COLORS = {
  smith: '#e0995a', scholar: '#7fa8d9', innkeeper: '#d9b37f', watchkeeper: '#88c9b8',
  alchemist: '#b083c9', clockwright: '#c9b083', foreman: '#d97f7f', traveler: '#a8a8a8',
};

const roster = new Map();   // agent_id → { name, archetype, idx }
const sprites = new Map();  // sprite_id → sprite
const sessionOrdinals = new Map(); // session_id → ordinal (for Gazette labels)
const particles = [];
const grassDots = Array.from({ length: 320 }, () => ({
  x: Math.random() * W, y: Math.random() * H, r: 1 + Math.random() * 2.2,
  c: Math.random() > 0.5 ? '#79a25e' : '#93bb77',
}));
let filterAgent = null;

function homePos(idx) { return { x: HOME_ROW.x0 + idx * HOME_ROW.dx, y: HOME_ROW.y - 28 }; }
function districtPos(id, jitter = 30) {
  const d = DISTRICTS[id] ?? DISTRICTS.town_square;
  return { x: d.x + (Math.random() - 0.5) * jitter, y: d.y + 46 + (Math.random() - 0.5) * 10 };
}

function activeCount(agentId) {
  let n = 0;
  for (const s of sprites.values()) if (s.kind === 'embodiment' && s.agentId === agentId && !s.dying) n++;
  return n;
}

function makeSprite(id, kind, agentId, opts = {}) {
  const a = roster.get(agentId);
  const start = kind === 'apprentice' ? districtPos('guildhall') : homePos(a?.idx ?? 0);
  return {
    id, kind, agentId, name: opts.name ?? a?.name ?? id,
    archetype: a?.archetype ?? 'traveler', ordinal: opts.ordinal ?? 1, parent: opts.parent ?? null,
    x: start.x, y: start.y, fx: start.x, fy: start.y, tx: start.x, ty: start.y,
    walkStart: 0, walkDur: 0, at: kind === 'apprentice' ? 'guildhall' : 'home',
    session: kind === 'embodiment' || kind === 'apprentice',
    thinking: false, asleep: kind === 'resident',
    gestures: [], dying: 0, dieOnArrival: false,
  };
}

function ensureResident(agentId) {
  if (!sprites.has(agentId)) sprites.set(agentId, makeSprite(agentId, 'resident', agentId));
}

function walkTo(sprite, target, dur) {
  const a = roster.get(sprite.agentId);
  const pos = target === 'home' ? homePos(a?.idx ?? 0) : districtPos(target);
  sprite.fx = sprite.x; sprite.fy = sprite.y;
  sprite.tx = pos.x; sprite.ty = pos.y;
  sprite.walkStart = performance.now(); sprite.walkDur = dur ?? 900;
  sprite.at = target;
}

// ---------- instruction application ----------
function applyInstruction(ins) {
  switch (ins.action) {
    case 'spawn_embodiment': {
      sessionOrdinals.set(ins.session_id, ins.ordinal);
      if (!sprites.has(ins.id)) {
        sprites.set(ins.id, makeSprite(ins.id, 'embodiment', ins.agent, { name: ins.name, ordinal: ins.ordinal }));
      }
      return;
    }
    case 'despawn_embodiment': {
      const s = sprites.get(ins.id);
      if (s) s.dieOnArrival = true;
      return;
    }
    case 'spawn_apprentice': {
      const parent = sprites.get(ins.parent);
      const s = makeSprite(ins.id, 'apprentice', parent?.agentId ?? ins.parent, { name: ins.name, parent: ins.parent });
      sprites.set(ins.id, s);
      return;
    }
    case 'despawn_apprentice': {
      const s = sprites.get(ins.id);
      if (s) { s.dieOnArrival = true; walkTo(s, 'guildhall', 700); }
      return;
    }
  }
  const s = sprites.get(ins.citizen);
  if (!s) return;
  switch (ins.action) {
    case 'walk_to': walkTo(s, ins.target, ins.duration_ms); break;
    case 'gesture':
      s.gestures.push({ call: ins.call, name: ins.name, label: ins.label ?? '', at: s.at, started: performance.now() });
      break;
    case 'gesture_end': {
      const i = s.gestures.findIndex((g) => g.call === ins.call);
      const g = i >= 0 ? s.gestures.splice(i, 1)[0] : s.gestures.pop();
      if (ins.status === 'error' || ins.status === 'timeout') burst(s.x, s.y - 10, 'smoke');
      else if (ins.status === 'denied') burst(s.x, s.y - 10, 'deny');
      else if (g) burst(s.x, s.y - 14, 'ok');
      const nxt = s.gestures[s.gestures.length - 1];
      if (nxt && nxt.at !== s.at) walkTo(s, nxt.at, 600);
      break;
    }
    case 'state':
      if (ins.state === 'awake') { s.session = true; s.asleep = false; }
      if (ins.state === 'asleep') { s.session = false; s.asleep = true; s.thinking = false; }
      if (ins.state === 'thinking') s.thinking = true;
      if (ins.state === 'idle') s.thinking = false;
      break;
    case 'effect': {
      const d = DISTRICTS[ins.at ?? s.at];
      if (d) burst(d.x, d.y, ins.name === 'bell' ? 'ring' : 'ok');
      break;
    }
  }
}

// ---------- particles ----------
function burst(x, y, kind) {
  const n = kind === 'ring' ? 1 : kind === 'smoke' ? 10 : 6;
  for (let i = 0; i < n; i++) {
    particles.push({
      kind, x: x + (Math.random() - 0.5) * 8, y, born: performance.now(),
      vx: (Math.random() - 0.5) * 22, vy: kind === 'smoke' ? -14 - Math.random() * 12 : -26 - Math.random() * 16,
      life: kind === 'ring' ? 900 : 700 + Math.random() * 400,
    });
  }
}
const GESTURE_FX = {
  hammer:  { kind: 'spark', color: '#ffb347', every: 320 },
  shelve:  { kind: 'page',  color: '#f0e6c8', every: 500 },
  spyglass:{ kind: 'spark', color: '#9ecfff', every: 450 },
  crates:  { kind: 'page',  color: '#c9995c', every: 520 },
  letter:  { kind: 'pigeon',color: '#f5f5f0', every: 900 },
  stamp:   { kind: 'spark', color: '#c9c9e0', every: 550 },
  wind:    { kind: 'spark', color: '#e0d9a8', every: 500 },
  bell:    { kind: 'ring',  color: '#d9c2ff', every: 800 },
  wait:    { kind: 'q',     color: '#ffd98a', every: 800 },
  tinker:  { kind: 'spark', color: '#b8b8b8', every: 420 },
};

function emitGestureFx(s, g, now) {
  const fx = GESTURE_FX[g.name] ?? GESTURE_FX.tinker;
  if (!g.lastFx || now - g.lastFx > fx.every) {
    g.lastFx = now;
    particles.push({
      kind: fx.kind, color: fx.color, x: s.x + (Math.random() - 0.5) * 14, y: s.y - 16,
      born: now, vx: fx.kind === 'pigeon' ? 34 : (Math.random() - 0.5) * 26,
      vy: fx.kind === 'pigeon' ? -30 : -22 - Math.random() * 18,
      life: fx.kind === 'pigeon' ? 1600 : 750,
    });
  }
}

// ---------- drawing ----------
function drawWorld(now) {
  ctx.fillStyle = '#86b06a'; ctx.fillRect(0, 0, W, H);
  for (const d of grassDots) { ctx.fillStyle = d.c; ctx.fillRect(d.x, d.y, d.r, d.r); }
  ctx.fillStyle = '#4a7d9e'; ctx.beginPath();
  ctx.moveTo(W, 520); ctx.quadraticCurveTo(1000, 620, 940, H); ctx.lineTo(W, H); ctx.fill();
  ctx.fillStyle = '#5d90b1';
  for (let i = 0; i < 8; i++) ctx.fillRect(985 + (i % 3) * 55, 570 + i * 27, 26, 3);

  const ts = DISTRICTS.town_square;
  ctx.strokeStyle = '#d9c49a'; ctx.lineWidth = 10; ctx.lineCap = 'round'; ctx.globalAlpha = 0.75;
  for (const [id, d] of Object.entries(DISTRICTS)) {
    if (id === 'town_square') continue;
    ctx.beginPath(); ctx.moveTo(ts.x, ts.y + 30); ctx.lineTo(d.x, d.y + 30); ctx.stroke();
  }
  ctx.beginPath(); ctx.moveTo(ts.x, ts.y + 30); ctx.lineTo(600, HOME_ROW.y); ctx.stroke();
  ctx.globalAlpha = 1;

  // buildings glow with worker count — ambient load, honestly derived
  const busy = new Map();
  for (const s of sprites.values()) if (s.gestures.length) busy.set(s.at, (busy.get(s.at) ?? 0) + 1);
  for (const [id, d] of Object.entries(DISTRICTS)) {
    const heat = busy.get(id) ?? 0;
    if (heat) {
      ctx.fillStyle = `rgba(255, 216, 138, ${Math.min(0.16 + heat * 0.1, 0.4)})`;
      ctx.beginPath(); ctx.arc(d.x, d.y + 10, 58 + heat * 6, 0, 7); ctx.fill();
    }
    ctx.fillStyle = d.color; roundRect(d.x - 34, d.y - 14, 68, 46, 5);
    ctx.fillStyle = 'rgba(0,0,0,.28)';
    ctx.beginPath(); ctx.moveTo(d.x - 40, d.y - 12); ctx.lineTo(d.x, d.y - 38); ctx.lineTo(d.x + 40, d.y - 12); ctx.fill();
    ctx.font = '20px serif'; ctx.textAlign = 'center'; ctx.fillText(d.icon, d.x, d.y + 16);
    ctx.font = 'bold 10px ui-monospace, monospace'; ctx.fillStyle = '#2b2417';
    ctx.fillText(d.name.toUpperCase(), d.x, d.y + 44);
  }
  // houses: one per registered agent; window brightness = live executions
  for (const [agentId, a] of roster) {
    const h = homePos(a.idx);
    const n = activeCount(agentId);
    ctx.fillStyle = '#8a6f52'; roundRect(h.x - 18, h.y + 6, 36, 24, 3);
    ctx.fillStyle = 'rgba(0,0,0,.3)';
    ctx.beginPath(); ctx.moveTo(h.x - 22, h.y + 8); ctx.lineTo(h.x, h.y - 6); ctx.lineTo(h.x + 22, h.y + 8); ctx.fill();
    ctx.fillStyle = n > 0 ? '#ffd98a' : '#3a3229';
    ctx.fillRect(h.x - 4, h.y + 14, 8, 10);
    if (n > 1) { // concurrent executions: count over the door
      ctx.font = 'bold 10px ui-monospace, monospace'; ctx.fillStyle = '#ffd98a';
      ctx.fillText(`×${n}`, h.x + 14, h.y + 4);
    }
  }
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fill();
}

function drawSprite(s, now) {
  if (s.kind === 'resident' && activeCount(s.agentId) > 0) return; // identity is out working

  let t = s.walkDur ? Math.min((now - s.walkStart) / s.walkDur, 1) : 1;
  t = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
  s.x = s.fx + (s.tx - s.fx) * t; s.y = s.fy + (s.ty - s.fy) * t;
  const walking = t < 1;
  if (!walking && s.dieOnArrival && !s.dying) s.dying = now;
  const bob = walking ? Math.sin(now / 70) * 2.2 : 0;
  const r = s.kind === 'apprentice' ? 5.5 : 8;
  const color = s.kind === 'apprentice' ? '#9fb4c9' : (ARCH_COLORS[s.archetype] ?? ARCH_COLORS.traveler);
  const alpha = s.dying ? Math.max(1 - (now - s.dying) / 900, 0) : 1;

  ctx.globalAlpha = alpha;
  ctx.fillStyle = 'rgba(0,0,0,.2)';
  ctx.beginPath(); ctx.ellipse(s.x, s.y + r + 3, r, 3, 0, 0, 7); ctx.fill();
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.arc(s.x, s.y + bob, r, 0, 7); ctx.fill();
  ctx.fillStyle = '#f0d5b8';
  ctx.beginPath(); ctx.arc(s.x, s.y - r - 2 + bob, r * 0.62, 0, 7); ctx.fill();
  if (s.session && s.kind === 'embodiment') { // lantern
    ctx.fillStyle = '#ffd98a'; ctx.beginPath(); ctx.arc(s.x + r + 3, s.y + bob, 2.5, 0, 7); ctx.fill();
  }
  // ordinal badge whenever this agent runs multiple executions
  if (s.kind === 'embodiment' && (s.ordinal > 1 || activeCount(s.agentId) > 1)) {
    ctx.fillStyle = '#20301f';
    ctx.beginPath(); ctx.arc(s.x + r + 2, s.y - r - 4 + bob, 5.5, 0, 7); ctx.fill();
    ctx.font = 'bold 8px ui-monospace, monospace'; ctx.fillStyle = '#ffd98a'; ctx.textAlign = 'center';
    ctx.fillText(String(s.ordinal), s.x + r + 2, s.y - r - 1 + bob);
  }
  ctx.font = `${s.kind === 'apprentice' ? 8 : 10}px ui-monospace, monospace`;
  ctx.textAlign = 'center'; ctx.fillStyle = filterAgent === s.agentId ? '#ffd98a' : '#20301f';
  ctx.fillText(s.name, s.x, s.y + r + 14);

  if (s.thinking) { ctx.font = '11px serif'; ctx.fillText('💭', s.x + 12, s.y - r - 8); }
  if (s.asleep) {
    ctx.font = '10px ui-monospace, monospace'; ctx.fillStyle = '#4a5c50';
    ctx.fillText('z', s.x + 10, s.y - r - 6 - (now / 300 % 6));
  }
  const g = s.gestures[s.gestures.length - 1];
  if (g && !walking && !s.dying) {
    emitGestureFx(s, g, now);
    const label = (g.label || g.name).slice(0, 30);
    ctx.font = '9px ui-monospace, monospace';
    const w = ctx.measureText(label).width + 10;
    ctx.fillStyle = 'rgba(20,28,22,.82)'; roundRect(s.x - w / 2, s.y - r - 26, w, 14, 4);
    ctx.fillStyle = '#ffd98a'; ctx.fillText(label, s.x, s.y - r - 16);
  }
  ctx.globalAlpha = 1;
  if (s.dying && now - s.dying > 900) sprites.delete(s.id);
}

function drawParticles(now) {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    const age = now - p.born, t = age / p.life;
    if (t >= 1) { particles.splice(i, 1); continue; }
    const x = p.x + (p.vx ?? 0) * age / 1000, y = p.y + (p.vy ?? 0) * age / 1000;
    ctx.globalAlpha = 1 - t;
    switch (p.kind) {
      case 'spark': ctx.fillStyle = p.color ?? '#ffb347'; ctx.fillRect(x, y, 3, 3); break;
      case 'page': ctx.fillStyle = p.color ?? '#f0e6c8'; ctx.fillRect(x, y, 5, 7); break;
      case 'smoke': ctx.fillStyle = '#5a5a5a'; ctx.beginPath(); ctx.arc(x, y, 3 + t * 6, 0, 7); ctx.fill(); break;
      case 'ok': ctx.fillStyle = '#8fe0a0'; ctx.fillRect(x, y, 3, 3); break;
      case 'deny': ctx.font = '12px serif'; ctx.fillText('⚔️', x, y); break;
      case 'q': ctx.font = '12px ui-monospace'; ctx.fillStyle = p.color; ctx.fillText('?', x, y); break;
      case 'ring':
        ctx.strokeStyle = p.color ?? '#d9c2ff'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(p.x, p.y, 6 + t * 30, 0, 7); ctx.stroke(); break;
      case 'pigeon': {
        ctx.fillStyle = p.color;
        const flap = Math.sin(age / 60) * 3;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - 7, y - 4 + flap); ctx.lineTo(x - 3, y + 2); ctx.fill();
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 4, y - 4 - flap); ctx.lineTo(x + 6, y + 1); ctx.fill();
        break;
      }
    }
    ctx.globalAlpha = 1;
  }
}

function frame(now) {
  drawWorld(now);
  drawParticles(now);
  for (const s of sprites.values()) drawSprite(s, now);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---------- gazette ----------
const evts = document.getElementById('evts');
function addGazette(e) {
  if (filterAgent && e.agent_id !== filterAgent) return;
  const row = document.createElement('div');
  const cls = e.type.startsWith('tool') ? 'tool' : e.type.startsWith('delegation') ? 'deleg'
    : e.type.startsWith('session') ? 'sess' : '';
  const isErr = e.payload?.status === 'error' || e.payload?.status === 'denied';
  row.className = `evt ${cls} ${isErr ? 'err' : ''}`;
  const t = (e.ts ?? e.received ?? '').slice(11, 19);
  let who = roster.get(e.agent_id)?.name ?? e.agent_id ?? '';
  const ord = sessionOrdinals.get(e.session_id);
  if (ord > 1) who += `·${ord}`;
  const sum = e.payload?.summary ?? e.payload?.tool ?? e.payload?.child_name ?? e.payload?.state ?? '';
  row.innerHTML = `<span class="t">${t}</span><span class="badge">${e.type}</span>` +
    `<span class="who">${esc(who)}</span><span class="sum">${esc(String(sum))}</span>`;
  evts.prepend(row);
  while (evts.children.length > 400) evts.lastChild.remove();
}
function esc(s) { return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c])); }

canvas.addEventListener('click', (ev) => {
  const rect = canvas.getBoundingClientRect();
  const x = (ev.clientX - rect.left) * (W / rect.width);
  const y = (ev.clientY - rect.top) * (H / rect.height);
  let best = null, bd = 26;
  for (const s of sprites.values()) {
    const d = Math.hypot(s.x - x, s.y - y);
    if (d < bd) { bd = d; best = s; }
  }
  filterAgent = best ? best.agentId : null;
  document.getElementById('filter').style.display = filterAgent ? 'block' : 'none';
  document.getElementById('filterName').textContent = filterAgent ? (roster.get(filterAgent)?.name ?? filterAgent) : '';
  evts.innerHTML = '';
});
document.getElementById('clearFilter').onclick = () => {
  filterAgent = null; document.getElementById('filter').style.display = 'none'; evts.innerHTML = '';
};

// ---------- server connection ----------
const world = new URLSearchParams(location.search).get('world') ?? 'dev';
document.getElementById('worldName').textContent = world;
const conn = document.getElementById('conn');
const es = new EventSource(`/v1/worlds/${world}/choreo`);
es.onopen = () => { conn.textContent = '● live'; conn.className = ''; };
es.onerror = () => { conn.textContent = '○ reconnecting…'; conn.className = 'off'; };
es.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.snapshot) {
    for (const a of msg.snapshot.agents) {
      roster.set(a.id, { name: a.name, archetype: a.passport.archetype, idx: a.idx });
      ensureResident(a.id);
    }
    for (const e of msg.snapshot.embodiments ?? []) {
      sessionOrdinals.set(e.session_id, e.ordinal);
      if (!sprites.has(e.id)) {
        sprites.set(e.id, makeSprite(e.id, 'embodiment', e.agent, { ordinal: e.ordinal }));
      }
      const s = sprites.get(e.id);
      s.thinking = e.thinking;
      if (e.at && e.at !== 'home') walkTo(s, e.at, 400);
    }
    for (const ap of msg.snapshot.apprentices ?? []) {
      if (!sprites.has(ap.id)) {
        const parent = sprites.get(ap.parent);
        sprites.set(ap.id, makeSprite(ap.id, 'apprentice', parent?.agentId ?? ap.parent,
          { name: ap.name, parent: ap.parent }));
      }
    }
    // restore in-flight work so a late-joining viewer sees the true "now"
    for (const oc of msg.snapshot.open_calls ?? []) {
      const s = sprites.get(oc.sprite);
      if (!s || s.gestures.some((g) => g.call === oc.key)) continue;
      walkTo(s, oc.district, 400);
      s.gestures.push({ call: oc.key, name: oc.gesture, label: oc.label, at: oc.district, started: performance.now() });
    }
    for (const e of msg.snapshot.recent_events ?? []) addGazette(e);
  }
  if (msg.registered) {
    roster.set(msg.registered.id, {
      name: msg.registered.name, archetype: msg.registered.passport.archetype, idx: msg.registered.idx,
    });
    ensureResident(msg.registered.id);
  }
  if (msg.event) addGazette(msg.event);
  if (msg.instructions) for (const ins of msg.instructions) applyInstruction(ins);
};
