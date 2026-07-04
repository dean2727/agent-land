#!/usr/bin/env node
// Agent Land ← Claude Code hooks adapter.
// Invoked by Claude Code hooks (SessionStart, PreToolUse, PostToolUse, …) with
// a JSON payload on stdin. Translates it into ALP events and POSTs them to the
// Agent Land server. Design rules:
//   - NEVER block or fail the agent: always exit 0, no stdout, short timeout.
//   - Delegation is derived from the Task/Agent tool (spawn on Pre, return on
//     Post). Subagent tool calls share the parent session, so the server
//     attributes calls made while a delegation is open to the apprentice.
const URL_BASE = process.env.AGENT_LAND_URL ?? 'http://127.0.0.1:4123';
const WORLD = process.env.AGENT_LAND_WORLD ?? 'dev';
const AGENT = process.env.AGENT_LAND_AGENT_ID ?? 'agt_unknown';

const DELEGATION_TOOLS = new Set(['Task', 'Agent']);

function summarize(tool, input = {}) {
  const trunc = (s, n = 64) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s);
  const base = (p) => (p ? String(p).split('/').pop() : null);
  switch (tool) {
    case 'Bash': return trunc(input.command);
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': return base(input.file_path);
    case 'Glob': case 'Grep': return trunc(input.pattern);
    case 'WebSearch': return trunc(input.query);
    case 'WebFetch': return trunc(input.url);
    case 'Task': case 'Agent': return trunc(input.description ?? input.prompt, 48);
    default: {
      const v = Object.values(input).find((x) => typeof x === 'string');
      return v ? trunc(v, 48) : null;
    }
  }
}

function toEvents(h) {
  const ts = new Date().toISOString();
  const ev = (type, payload = {}) => ({
    alp: 1, type, agent_id: AGENT, session_id: h.session_id ?? null, ts, payload,
  });
  let tool = h.tool_name ?? '';
  let mcp = null;
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (m) { mcp = m[1]; tool = m[2]; }
  const callId = h.tool_use_id ?? null;

  switch (h.hook_event_name) {
    case 'SessionStart':
      return [ev('session.started', { trigger: h.source ?? 'human' })];
    case 'UserPromptSubmit':
      return [ev('agent.status', { state: 'thinking' })];
    case 'PreToolUse': {
      // started BEFORE spawned: the Task gesture belongs to the parent; only
      // calls made after the apprentice exists are attributed to it.
      const out = [ev('tool.call.started', {
        call_id: callId, tool, mcp_server: mcp, summary: summarize(h.tool_name, h.tool_input),
      })];
      if (DELEGATION_TOOLS.has(h.tool_name)) {
        out.push(ev('delegation.spawned', {
          child_name: h.tool_input?.subagent_type ?? h.tool_input?.description?.slice(0, 24) ?? 'apprentice',
          inherits_context: h.tool_input?.subagent_type === 'fork',
        }));
      }
      return out;
    }
    case 'PostToolUse': {
      const r = h.tool_response;
      const failed = r?.is_error === true || (typeof r === 'object' && r !== null && 'error' in r);
      const out = [ev('tool.call.finished', {
        call_id: callId, tool, mcp_server: mcp, status: failed ? 'error' : 'ok',
      })];
      if (DELEGATION_TOOLS.has(h.tool_name)) {
        out.push(ev('delegation.returned', { status: failed ? 'error' : 'ok' }));
      }
      return out;
    }
    case 'Notification': {
      const msg = h.message ?? '';
      if (/permission|approv/i.test(msg)) return [ev('approval.requested', { summary: msg.slice(0, 80) })];
      return [ev('log.note', { summary: msg.slice(0, 80) })];
    }
    case 'SubagentStop':
      return [ev('delegation.returned', { status: 'ok' })];
    case 'Stop':
    case 'SessionEnd':
      return [ev('session.ended', { outcome: 'ok' })];
    case 'PreCompact':
      return [ev('log.note', { summary: 'compacting context (campfire)' })];
    default:
      return [];
  }
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const hook = JSON.parse(raw);
  const events = toEvents(hook);
  if (!events.length) return;
  await fetch(`${URL_BASE}/v1/worlds/${WORLD}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.AGENT_LAND_KEY ?? 'dev'}` },
    body: JSON.stringify(events),
    signal: AbortSignal.timeout(1500),
  });
}

main().catch(() => {}).finally(() => process.exit(0));
