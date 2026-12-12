#!/usr/bin/env node
// Mia Flow as an MCP server (stdio). An assistant such as Claude or ChatGPT
// gives Mia direction and reads back what she did. See README.md.
import readline from 'node:readline';
import { createFlow } from './flow-client.mjs';

const seconds = { type: 'integer', minimum: 0, maximum: 110, description: 'How long to wait for Mia, in seconds.' };
export const TOOLS = [
  { name: 'flow_tell', description: "Tell Mia what to do, in plain words, and wait for her answer. Mia does the work herself with her own bots, tools and browser. Returns what she said, the steps she took, anything waiting for the person's OK, and whether she is still working.",
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'What Mia should do.' }, wait_seconds: { ...seconds, default: 60 } }, required: ['text'] } },
  { name: 'flow_check', description: 'See what Mia has said and done since the last call, and whether she is still working or waiting for an OK.',
    inputSchema: { type: 'object', properties: { wait_seconds: { ...seconds, default: 0 } } } },
  { name: 'flow_think', description: "Only when the connector is set up to be Mia's mind. Give Mia's next move for the step shown in your_move: words for her to say, tools of hers to call, or both. Mia carries it out herself. Returns her next step to think about (your_move), or what she said when the run is over.",
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', description: 'The id from your_move.' },
      say: { type: 'string', description: 'What Mia says. With no tool calls, this ends her turn.' },
      tool_calls: { type: 'array', description: "Tools of Mia's to call, from your_move.tools.", items: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] } },
      wait_seconds: { ...seconds, default: 60 } }, required: ['id'] } },
  { name: 'flow_request', description: "Read all of one part of the step Mia is waiting on: her instructions, one tool's full description, or every message.",
    inputSchema: { type: 'object', properties: { part: { type: 'string', enum: ['instructions', 'tool', 'messages'], default: 'instructions' }, name: { type: 'string', description: 'The tool name, for part "tool".' } } } },
  { name: 'flow_stop', description: 'Stop what Mia is working on in Flow.', inputSchema: { type: 'object', properties: {} } },
];

export function createServer(flow) {
  const run = {
    flow_tell: (args) => flow.tell(args.text, args.wait_seconds),
    flow_check: (args) => flow.check(args.wait_seconds),
    flow_think: (args) => flow.think(args, args.wait_seconds),
    flow_request: (args) => flow.request(args),
    flow_stop: () => flow.stop(),
  };
  return async function handle(message) {
    const { id, method, params } = message || {};
    const answer = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      return answer({ protocolVersion: params && params.protocolVersion || '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'mia-flow', version: '0.2.0' },
        instructions: "Mia does the work with her own tools, bots and browser. When an answer has your_move, you are Mia's mind for that step: read it and answer with flow_think, as Mia, following her instructions. Never answer an approval for the person: they give it in Mia." });
    }
    if (method === 'ping') return answer({});
    if (method === 'tools/list') return answer({ tools: TOOLS });
    if (method === 'tools/call') {
      const tool = run[params && params.name];
      if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'No such tool.' } };
      try {
        const result = await tool(params.arguments || {});
        return answer({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
      } catch (error) {
        return answer({ content: [{ type: 'text', text: error && error.message || 'That did not work.' }], isError: true });
      }
    }
    if (id === undefined) return null;
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Not supported.' } };
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const handle = createServer(createFlow());
  let last = Promise.resolve();
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    last = last.then(() => handle(message)).then((reply) => { if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`); });
  });
}
