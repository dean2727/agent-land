#!/usr/bin/env node
// Replay a recorded session from the event log into a world at a fixed pace.
// Phase-2's replay feature in miniature: same ingest pipeline, fed from history.
//   node test/replay.js [jsonl] [world] [gap_ms] [session_filter]
import { readFileSync } from 'node:fs';

const [file = 'packages/server/data/events-dev.jsonl', world = 'replay',
       gapMs = '1800', sessionFilter = ''] = process.argv.slice(2);
const URL_BASE = process.env.AGENT_LAND_URL ?? 'http://127.0.0.1:4123';

const all = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
// default: replay the LAST session in the log
const lastStart = all.map((e) => e.type).lastIndexOf('session.started');
const events = sessionFilter
  ? all.filter((e) => e.session_id === sessionFilter)
  : all.slice(lastStart);

// the replay world needs the citizen registered
await fetch(`${URL_BASE}/v1/worlds/${world}/agents`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    alp: 1, name: 'forge-runner', role: 'Codes, builds and ships demo software for Agent Land',
    model: 'claude-sonnet-5',
    harness: {
      kind: 'claude-code',
      tools: [{ name: 'Bash' }, { name: 'Read' }, { name: 'Write' }, { name: 'Glob' }, { name: 'Task' }],
      mcp_servers: [{ name: 'slack', tools: ['send_message'] }],
    },
  }),
});

console.log(`replaying ${events.length} events into world "${world}" at ${gapMs}ms/event`);
for (const e of events) {
  const { id, received, ...evt } = e; // server re-assigns ids
  await fetch(`${URL_BASE}/v1/worlds/${world}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify([evt]),
  });
  process.stdout.write(`  ${evt.type} ${evt.payload?.tool ?? ''}\n`);
  await new Promise((r) => setTimeout(r, Number(gapMs)));
}
console.log('replay done');
