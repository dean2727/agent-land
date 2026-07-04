#!/usr/bin/env node
// Register a Codex CLI agent with Agent Land. Usage:
//   node register.js <name> "<role text>"
const URL_BASE = process.env.AGENT_LAND_URL ?? 'http://127.0.0.1:4123';
const WORLD = process.env.AGENT_LAND_WORLD ?? 'dev';

const [name = 'codex-dev', role = 'Codes, builds, and ships software'] = process.argv.slice(2);

// Tool names match what stream.js emits at runtime, so the passport's
// districts line up with where the citizen will actually walk.
const manifest = {
  alp: 1,
  name,
  role,
  model: 'gpt-5.3-codex',
  harness: {
    kind: 'codex',
    tools: [
      { name: 'shell', description: 'Executes shell commands' },
      { name: 'apply_patch', description: 'Edits files by applying patches' },
      { name: 'web_search', description: 'Searches the web' },
      { name: 'spawn_agent', description: 'Spawns collaborating agents' },
    ],
    skills: [],
    mcp_servers: [],
  },
  detail_level: 'summary',
};

const res = await fetch(`${URL_BASE}/v1/worlds/${WORLD}/agents`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(manifest),
});
const body = await res.json();
if (!res.ok) { console.error('registration failed:', body); process.exit(1); }
console.log(`registered ${body.agent_id} in world "${WORLD}"`);
console.log(`  archetype: ${body.passport.archetype}`);
console.log(`  districts: ${body.passport.districts.join(', ')}`);
console.log(`  equipment: ${body.passport.equipment.join(', ')}`);
