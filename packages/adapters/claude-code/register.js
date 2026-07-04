#!/usr/bin/env node
// Register a Claude Code agent with Agent Land. Usage:
//   node register.js <name> "<role text>"
const URL_BASE = process.env.AGENT_LAND_URL ?? 'http://127.0.0.1:4123';
const WORLD = process.env.AGENT_LAND_WORLD ?? 'dev';

const [name = 'claude-dev', role = 'Codes, builds, and ships software'] = process.argv.slice(2);

const manifest = {
  alp: 1,
  name,
  role,
  model: 'claude-sonnet-5',
  harness: {
    kind: 'claude-code',
    tools: [
      { name: 'Bash', description: 'Executes shell commands' },
      { name: 'Read' }, { name: 'Write' }, { name: 'Edit' },
      { name: 'Glob' }, { name: 'Grep' },
      { name: 'WebSearch', description: 'Searches the web' },
      { name: 'Task', description: 'Spawns subagents' },
    ],
    skills: [],
    mcp_servers: [{ name: 'slack', tools: ['send_message'] }],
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
