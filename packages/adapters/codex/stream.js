#!/usr/bin/env node
// Agent Land ← OpenAI Codex CLI adapter (runner).
// Codex has no hook system; instead `codex exec --json` writes a JSONL thread
// event stream to stdout. Pipe it through this script:
//
//   codex exec --json "fix the failing test" | node packages/adapters/codex/stream.js
//
// Design rules (same spirit as the Claude Code hook):
//   - NEVER break the pipeline: every input line is echoed to stdout verbatim,
//     translation/POST failures are swallowed, exit code is always 0.
//   - Events POST in stream order (serialized on a promise chain) so the
//     choreography fold sees started before finished.
//   - EOF (or SIGINT/SIGTERM) emits session.ended — Codex has no explicit
//     session-end event; process end IS the end of the session.
import readline from 'node:readline';
import { createTranslator } from './translate.js';

const URL_BASE = process.env.AGENT_LAND_URL ?? 'http://127.0.0.1:4123';
const WORLD = process.env.AGENT_LAND_WORLD ?? 'dev';
const AGENT = process.env.AGENT_LAND_AGENT_ID ?? 'agt_unknown';

const translator = createTranslator({ agentId: AGENT });
let queue = Promise.resolve();

function post(events) {
  if (!events.length) return;
  queue = queue.then(() =>
    fetch(`${URL_BASE}/v1/worlds/${WORLD}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.AGENT_LAND_KEY ?? 'dev'}` },
      body: JSON.stringify(events),
      signal: AbortSignal.timeout(1500),
    }).catch(() => {}) // server down → drop silently, never stall the pipe
  );
}

let done = false;
async function finish(outcome) {
  if (done) return;
  done = true;
  post(translator.finish(outcome));
  await queue;
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  process.stdout.write(line + '\n'); // tee: downstream consumers see the raw stream
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return; // non-JSON noise (warnings, partial lines) passes through untouched
  }
  try {
    post(translator.translate(event));
  } catch {
    // a malformed event must never kill the adapter
  }
});
rl.on('close', () => finish());
process.on('SIGINT', () => finish('aborted'));
process.on('SIGTERM', () => finish('aborted'));
