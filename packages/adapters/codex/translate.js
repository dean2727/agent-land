// Agent Land ← OpenAI Codex CLI translator (pure, no I/O — see stream.js).
// Consumes the `codex exec --json` JSONL thread events and produces ALP events.
// Every Codex event type is handled; features Codex has that Claude Code lacks
// (reasoning summaries, plan/todo updates, token usage) map to Gazette-only
// types (log.note / message.emitted) — no new avatar actions or buildings.
//
// Codex thread events:   thread.started, turn.started, turn.completed,
//                        turn.failed, item.started, item.updated,
//                        item.completed, error
// Codex item types:      agent_message, reasoning, command_execution,
//                        file_change, mcp_tool_call, collab_tool_call,
//                        web_search, todo_list, error

const trunc = (s, n = 64) => (s && s.length > n ? s.slice(0, n - 1) + '…' : (s ?? null));
const base = (p) => (p ? String(p).split('/').pop() : null);

// Codex item statuses → ALP tool.call.finished statuses.
function callStatus(s) {
  switch (s) {
    case 'failed': return 'error';
    case 'declined': return 'denied'; // sandbox/approval refused the command
    default: return 'ok'; // 'completed' (and web_search, which has no status)
  }
}

// One tool.call.* payload per tool-shaped item type. Names are Codex-native;
// the taxonomy maps them to existing districts (shell → forge, apply_patch →
// archives, web_search → observatory, collab tools → guildhall).
function toolCall(item) {
  switch (item.type) {
    case 'command_execution':
      return { tool: 'shell', mcp_server: null, summary: trunc(item.command) };
    case 'mcp_tool_call': {
      const args = item.arguments != null && typeof item.arguments === 'object'
        ? trunc(JSON.stringify(item.arguments), 48)
        : trunc(item.arguments != null ? String(item.arguments) : null, 48);
      return { tool: item.tool ?? 'mcp_tool', mcp_server: item.server ?? null, summary: args };
    }
    case 'collab_tool_call':
      return {
        tool: item.tool ?? 'collab_tool', mcp_server: null,
        summary: trunc(item.prompt, 48) ?? trunc((item.receiver_thread_ids ?? []).join(', '), 48),
      };
    case 'web_search':
      return { tool: 'web_search', mcp_server: null, summary: trunc(item.query) };
    case 'file_change': {
      const paths = (item.changes ?? []).map((c) => base(c.path)).filter(Boolean);
      const summary = paths.length > 2
        ? `${paths.slice(0, 2).join(', ')} (+${paths.length - 2} more)`
        : paths.join(', ') || null;
      return { tool: 'apply_patch', mcp_server: null, summary };
    }
    default:
      return null;
  }
}

export function createTranslator({ agentId }) {
  let threadId = null;
  let failed = false;
  let emittedAny = false;
  const openItems = new Set(); // item ids with an emitted tool.call.started

  const ev = (type, payload = {}) => ({
    alp: 1, type, agent_id: agentId, session_id: threadId,
    ts: new Date().toISOString(), payload,
  });

  function items(event) {
    const item = event.item ?? {};
    const phase = event.type.split('.')[1]; // started | updated | completed
    const call = toolCall(item);

    // Tool-shaped items → paired tool.call events. Some item types are only
    // ever emitted as item.completed (file_change, web_search), so a missing
    // start is synthesized to keep gestures paired.
    if (call) {
      if (phase === 'started') {
        openItems.add(item.id);
        return [ev('tool.call.started', { call_id: item.id ?? null, ...call })];
      }
      if (phase === 'updated') return []; // progress only (e.g. aggregated output)
      const out = [];
      if (!openItems.has(item.id)) out.push(ev('tool.call.started', { call_id: item.id ?? null, ...call }));
      openItems.delete(item.id);
      out.push(ev('tool.call.finished', {
        call_id: item.id ?? null, tool: call.tool, mcp_server: call.mcp_server,
        status: callStatus(item.status),
      }));
      // Collab tools are Codex's delegation: a spawned agent appears as an
      // apprentice (existing Guildhall metaphor), and closing it returns them.
      if (item.type === 'collab_tool_call' && item.status !== 'failed') {
        const child = (item.receiver_thread_ids ?? [])[0] ?? null;
        if (item.tool === 'spawn_agent') {
          out.push(ev('delegation.spawned', {
            child_agent_id: child,
            child_name: trunc(item.prompt, 24) ?? 'collab agent',
            inherits_context: false,
          }));
        } else if (item.tool === 'close_agent') {
          out.push(ev('delegation.returned', { child_agent_id: child, status: 'ok' }));
        }
      }
      return out;
    }

    // Non-tool items are only meaningful at completion (Codex emits most of
    // them solely as item.completed anyway); todo_list also updates live.
    switch (item.type) {
      case 'agent_message':
        return phase === 'completed' ? [ev('message.emitted', { summary: trunc(item.text, 120) })] : [];
      case 'reasoning':
        return phase === 'completed' ? [ev('log.note', { summary: trunc(item.text, 80) })] : [];
      case 'todo_list': {
        const todos = item.items ?? [];
        const done = todos.filter((t) => t.completed).length;
        const next = todos.find((t) => !t.completed);
        const summary = `plan ${done}/${todos.length}` + (next ? ` — next: ${trunc(next.text, 48)}` : ' — done');
        return [ev('log.note', { summary })];
      }
      case 'error': // non-fatal warning surfaced as an item
        return phase === 'completed' ? [ev('log.note', { summary: trunc(item.message, 80), level: 'error' })] : [];
      default: // future Codex item types: Gazette-only, never invented world effects
        return phase === 'completed' ? [ev('log.note', { summary: `codex item: ${item.type ?? 'unknown'}` })] : [];
    }
  }

  return {
    /** One Codex JSONL event → zero or more ALP events (in order). */
    translate(event) {
      let out;
      switch (event.type) {
        case 'thread.started':
          threadId = event.thread_id ?? threadId;
          out = [ev('session.started', { trigger: 'human' })];
          break;
        case 'turn.started':
          out = [ev('agent.status', { state: 'thinking' })];
          break;
        case 'turn.completed': {
          const u = event.usage ?? {};
          out = [ev('agent.status', { state: 'idle' })];
          if (u.input_tokens != null || u.output_tokens != null) {
            out.push(ev('log.note', { summary: `turn done — ${u.input_tokens ?? 0} in / ${u.output_tokens ?? 0} out tokens` }));
          }
          break;
        }
        case 'turn.failed':
          failed = true;
          out = [
            ev('log.note', { summary: trunc(event.error?.message, 80) ?? 'turn failed', level: 'error' }),
            ev('agent.status', { state: 'idle' }),
          ];
          break;
        case 'error': // fatal stream error; session.ended follows at EOF
          failed = true;
          out = [ev('log.note', { summary: trunc(event.message, 80) ?? 'stream error', level: 'error' })];
          break;
        case 'item.started':
        case 'item.updated':
        case 'item.completed':
          out = items(event);
          break;
        default: // future top-level types: keep provenance, no world effect
          out = [ev('log.note', { summary: `codex event: ${event.type ?? 'unknown'}` })];
      }
      if (out.length) emittedAny = true;
      return out;
    },

    /** Call once when the stream ends. Empty if nothing was ever emitted. */
    finish(outcome) {
      if (!emittedAny && threadId === null) return [];
      return [ev('session.ended', { outcome: outcome ?? (failed ? 'error' : 'ok') })];
    },
  };
}
