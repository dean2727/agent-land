// Unit tests for the Codex CLI → ALP translator (packages/adapters/codex).
// Run: node --test test/codex-adapter.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTranslator } from '../packages/adapters/codex/translate.js';

const AGENT = 'agt_codex-dev';
const mk = () => createTranslator({ agentId: AGENT });

test('thread.started opens the session keyed by thread_id', () => {
  const t = mk();
  const out = t.translate({ type: 'thread.started', thread_id: 'th_1' });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'session.started');
  assert.equal(out[0].agent_id, AGENT);
  assert.equal(out[0].session_id, 'th_1');
  assert.equal(out[0].alp, 1);
});

test('turn lifecycle maps to agent.status thinking/idle with usage note', () => {
  const t = mk();
  t.translate({ type: 'thread.started', thread_id: 'th_1' });
  assert.equal(t.translate({ type: 'turn.started' })[0].payload.state, 'thinking');
  const done = t.translate({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 7 } });
  assert.equal(done[0].type, 'agent.status');
  assert.equal(done[0].payload.state, 'idle');
  assert.equal(done[1].type, 'log.note');
  assert.match(done[1].payload.summary, /100 in \/ 7 out/);
});

test('command_execution pairs started/finished with codex-native tool name', () => {
  const t = mk();
  t.translate({ type: 'thread.started', thread_id: 'th_1' });
  const item = { id: 'item_1', type: 'command_execution', command: 'cargo test', status: 'in_progress' };
  const started = t.translate({ type: 'item.started', item });
  assert.equal(started[0].type, 'tool.call.started');
  assert.deepEqual(
    { call_id: started[0].payload.call_id, tool: started[0].payload.tool, summary: started[0].payload.summary },
    { call_id: 'item_1', tool: 'shell', summary: 'cargo test' }
  );
  // progress updates carry no world effect
  assert.deepEqual(t.translate({ type: 'item.updated', item: { ...item, aggregated_output: '…' } }), []);
  const finished = t.translate({ type: 'item.completed', item: { ...item, status: 'completed', exit_code: 0 } });
  assert.equal(finished.length, 1);
  assert.equal(finished[0].type, 'tool.call.finished');
  assert.equal(finished[0].payload.call_id, 'item_1');
  assert.equal(finished[0].payload.status, 'ok');
});

test('failed and declined commands map to error and denied', () => {
  const t = mk();
  const failed = t.translate({
    type: 'item.completed',
    item: { id: 'i1', type: 'command_execution', command: 'x', status: 'failed' },
  });
  assert.equal(failed.at(-1).payload.status, 'error');
  const declined = t.translate({
    type: 'item.completed',
    item: { id: 'i2', type: 'command_execution', command: 'rm -rf /', status: 'declined' },
  });
  assert.equal(declined.at(-1).payload.status, 'denied');
});

test('completed-only items (file_change, web_search) get a synthesized start', () => {
  const t = mk();
  const fc = t.translate({
    type: 'item.completed',
    item: {
      id: 'item_2', type: 'file_change', status: 'completed',
      changes: [{ path: 'src/a.rs', kind: 'update' }, { path: 'src/b.rs', kind: 'add' }, { path: 'c.md', kind: 'add' }],
    },
  });
  assert.deepEqual(fc.map((e) => e.type), ['tool.call.started', 'tool.call.finished']);
  assert.equal(fc[0].payload.tool, 'apply_patch');
  assert.equal(fc[0].payload.summary, 'a.rs, b.rs (+1 more)');

  const ws = t.translate({
    type: 'item.completed',
    item: { id: 'item_3', type: 'web_search', query: 'rust axum sse' },
  });
  assert.deepEqual(ws.map((e) => e.type), ['tool.call.started', 'tool.call.finished']);
  assert.equal(ws[0].payload.tool, 'web_search');
  assert.equal(ws[0].payload.summary, 'rust axum sse');
});

test('mcp_tool_call carries server identity for the harbor/ships mapping', () => {
  const t = mk();
  const started = t.translate({
    type: 'item.started',
    item: { id: 'item_4', type: 'mcp_tool_call', server: 'github', tool: 'create_pr', arguments: { title: 'x' }, status: 'in_progress' },
  });
  assert.equal(started[0].payload.tool, 'create_pr');
  assert.equal(started[0].payload.mcp_server, 'github');
  const finished = t.translate({
    type: 'item.completed',
    item: { id: 'item_4', type: 'mcp_tool_call', server: 'github', tool: 'create_pr', status: 'failed' },
  });
  assert.equal(finished.length, 1);
  assert.equal(finished[0].payload.status, 'error');
});

test('collab spawn_agent/close_agent drive the delegation metaphor', () => {
  const t = mk();
  const spawn = t.translate({
    type: 'item.completed',
    item: {
      id: 'item_5', type: 'collab_tool_call', tool: 'spawn_agent', status: 'completed',
      sender_thread_id: 'th_1', receiver_thread_ids: ['th_2'], prompt: 'review the diff',
    },
  });
  assert.deepEqual(spawn.map((e) => e.type), ['tool.call.started', 'tool.call.finished', 'delegation.spawned']);
  assert.equal(spawn[2].payload.child_agent_id, 'th_2');
  assert.equal(spawn[2].payload.child_name, 'review the diff');

  const close = t.translate({
    type: 'item.completed',
    item: {
      id: 'item_6', type: 'collab_tool_call', tool: 'close_agent', status: 'completed',
      sender_thread_id: 'th_1', receiver_thread_ids: ['th_2'],
    },
  });
  assert.equal(close.at(-1).type, 'delegation.returned');
  assert.equal(close.at(-1).payload.child_agent_id, 'th_2');

  // failed collab calls never spawn phantom apprentices
  const bad = t.translate({
    type: 'item.completed',
    item: { id: 'item_7', type: 'collab_tool_call', tool: 'spawn_agent', status: 'failed', receiver_thread_ids: [] },
  });
  assert.ok(!bad.some((e) => e.type === 'delegation.spawned'));
});

test('gazette-only items: agent_message, reasoning, todo_list, error item', () => {
  const t = mk();
  const msg = t.translate({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'All tests pass.' } });
  assert.equal(msg[0].type, 'message.emitted');
  assert.equal(msg[0].payload.summary, 'All tests pass.');

  const reasoning = t.translate({ type: 'item.completed', item: { id: 'i', type: 'reasoning', text: '**Planning**' } });
  assert.equal(reasoning[0].type, 'log.note');

  const todo = t.translate({
    type: 'item.updated',
    item: { id: 'i', type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'fix tests', completed: false }] },
  });
  assert.equal(todo[0].type, 'log.note');
  assert.match(todo[0].payload.summary, /plan 1\/2 — next: fix tests/);

  const err = t.translate({ type: 'item.completed', item: { id: 'i', type: 'error', message: 'rate limited' } });
  assert.equal(err[0].type, 'log.note');
  assert.equal(err[0].payload.level, 'error');
});

test('turn.failed and stream error mark the session as failed at EOF', () => {
  const t = mk();
  t.translate({ type: 'thread.started', thread_id: 'th_1' });
  const failedTurn = t.translate({ type: 'turn.failed', error: { message: 'model overloaded' } });
  assert.deepEqual(failedTurn.map((e) => e.type), ['log.note', 'agent.status']);
  t.translate({ type: 'error', message: 'stream disconnected' });
  const ended = t.finish();
  assert.equal(ended[0].type, 'session.ended');
  assert.equal(ended[0].payload.outcome, 'error');
});

test('clean stream ends ok; abort outcome can be forced; empty stream ends silent', () => {
  const ok = mk();
  ok.translate({ type: 'thread.started', thread_id: 'th_1' });
  assert.equal(ok.finish()[0].payload.outcome, 'ok');

  const aborted = mk();
  aborted.translate({ type: 'thread.started', thread_id: 'th_1' });
  assert.equal(aborted.finish('aborted')[0].payload.outcome, 'aborted');

  assert.deepEqual(mk().finish(), []);
});

test('unknown future event and item types degrade to gazette notes', () => {
  const t = mk();
  const topLevel = t.translate({ type: 'thread.compacted' });
  assert.equal(topLevel[0].type, 'log.note');
  const item = t.translate({ type: 'item.completed', item: { id: 'i', type: 'hologram' } });
  assert.equal(item[0].type, 'log.note');
  assert.match(item[0].payload.summary, /hologram/);
});
