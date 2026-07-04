// ALP v1 — shared protocol helpers. Contract lives in docs/protocol.md.
export const ALP_VERSION = 1;

export const EVENT_TYPES = new Set([
  'session.started',
  'session.ended',
  'agent.status',
  'tool.call.started',
  'tool.call.finished',
  'approval.requested',
  'approval.resolved',
  'delegation.spawned',
  'delegation.returned',
  'message.emitted',
  'log.note',
]);

export function slug(name) {
  return (
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'agent'
  );
}

export function agentIdFor(name) {
  return `agt_${slug(name)}`;
}

// Light validation: returns a list of problems (empty = acceptable).
// Unknown types and extra fields pass through by design — emitters may run
// ahead of renderers (docs/protocol.md §2).
export function validateEvent(e) {
  const problems = [];
  if (!e || typeof e !== 'object') return ['event is not an object'];
  if (typeof e.type !== 'string') problems.push('missing type');
  if (typeof e.agent_id !== 'string') problems.push('missing agent_id');
  if (e.payload != null && typeof e.payload !== 'object') problems.push('payload must be an object');
  return problems;
}

// Split "mcp__slack__send_message" → { server: "slack", tool: "send_message" }.
export function parseMcpToolName(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(name));
  return m ? { server: m[1], tool: m[2] } : null;
}
