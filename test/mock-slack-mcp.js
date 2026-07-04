#!/usr/bin/env node
// Minimal stdio MCP server exposing one tool: send_message. Used by the test
// run so the agent exercises the messaging domain (→ Post Office) without
// touching real Slack. Newline-delimited JSON-RPC 2.0 per the MCP stdio spec.
import { createInterface } from 'node:readline';

const TOOLS = [{
  name: 'send_message',
  description: 'Send a message to a Slack channel',
  inputSchema: {
    type: 'object',
    properties: {
      channel: { type: 'string', description: 'Channel name, e.g. #general' },
      text: { type: 'string', description: 'Message text' },
    },
    required: ['channel', 'text'],
  },
}];

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id == null) return; // notification — no response
  switch (msg.method) {
    case 'initialize':
      reply(msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-slack', version: '0.1.0' },
      });
      break;
    case 'tools/list':
      reply(msg.id, { tools: TOOLS });
      break;
    case 'tools/call': {
      const { channel, text } = msg.params?.arguments ?? {};
      process.stderr.write(`[mock-slack] ${channel}: ${text}\n`);
      reply(msg.id, { content: [{ type: 'text', text: `Message delivered to ${channel}` }] });
      break;
    }
    case 'ping':
      reply(msg.id, {});
      break;
    default:
      reply(msg.id, {});
  }
});
