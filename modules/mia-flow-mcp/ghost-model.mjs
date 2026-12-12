#!/usr/bin/env node
// The stand-in for Mia's model. Mia's runtime asks a local model address for
// each thought (it treats this as its "LM Studio" provider). This answers
// those calls with what the assistant on the other end of the connector
// gives: each call waits here until the assistant answers it. Mia's tools,
// bots, browser and approvals stay hers; only the thinking comes from outside.
//
// Two doors: the model address Mia's runtime calls (this machine only), and a
// socket only the person's own account can open, where the connector reads
// what Mia is asking and gives the answer.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODEL = 'assistant';
const CONTEXT = 200000;
const MAX_BODY = 32 * 1024 * 1024;

export function ghostSettings(env = process.env) {
  return {
    port: Number(env.MIA_FLOW_GHOST_PORT) || 1234,
    socket: env.MIA_FLOW_GHOST_SOCKET || path.join(os.homedir(), '.config', 'mia-flow-mcp', 'ghost.sock'),
    waitMs: (Number(env.MIA_FLOW_GHOST_WAIT_MINUTES) || 15) * 60 * 1000,
  };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (part) => { size += part.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else parts.push(part); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { reject(new Error('not JSON')); } });
    req.on('error', reject);
  });
}

const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

// What the assistant gave, in the shape Mia's runtime expects from a model.
function completion(id, answer, stream) {
  const calls = (Array.isArray(answer.tool_calls) ? answer.tool_calls : []).map((call, index) => ({
    index, id: `call_${id}_${index}`, type: 'function',
    function: { name: String(call.name || ''), arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}) },
  }));
  const text = typeof answer.text === 'string' ? answer.text : '';
  const base = { id: `chatcmpl-${id}`, created: Math.floor(Date.now() / 1000), model: MODEL };
  const finish = calls.length ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (!stream) {
    const message = { role: 'assistant', content: text || null };
    if (calls.length) message.tool_calls = calls.map(({ index, ...call }) => call);
    return { ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage };
  }
  const chunk = (delta, finish_reason = null) => ({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] });
  const chunks = [chunk({ role: 'assistant', content: text })];
  if (calls.length) chunks.push(chunk({ tool_calls: calls }));
  chunks.push(chunk({}, finish));
  chunks.push({ ...base, object: 'chat.completion.chunk', choices: [], usage });
  return chunks;
}

export function createGhost(options = {}) {
  const waitMs = options.waitMs || ghostSettings().waitMs;
  const asked = new Map(); // id -> { id, at, body, finish }
  const waiters = new Set();
  let count = 0;

  const oldest = () => asked.values().next().value || null;
  const wake = () => { for (const waiter of waiters) waiter(); waiters.clear(); };

  // A model call from Mia's runtime: it waits until the assistant answers.
  async function think(req, res) {
    const body = await readJson(req);
    const id = `${Date.now().toString(36)}${(count += 1).toString(36)}`;
    const stream = body.stream === true;
    const done = (answer) => {
      if (!asked.delete(id)) return false;
      clearTimeout(timer);
      if (answer.error) { send(res, answer.status || 503, { error: { message: answer.error, type: 'assistant_unavailable' } }); return true; }
      const out = completion(id, answer, stream);
      if (!stream) { send(res, 200, out); return true; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      for (const part of out) res.write(`data: ${JSON.stringify(part)}\n\n`);
      res.end('data: [DONE]\n\n');
      return true;
    };
    const timer = setTimeout(() => done({ error: 'The assistant did not answer in time.', status: 504 }), waitMs);
    asked.set(id, { id, at: Date.now(), body, finish: done });
    res.on('close', () => { if (asked.delete(id)) clearTimeout(timer); });
    wake();
  }

  const models = () => ({
    models: [{ type: 'llm', key: MODEL, id: MODEL, display_name: 'Assistant (Flow connector)', publisher: 'mia-flow', max_context_length: CONTEXT,
      capabilities: { vision: false, trained_for_tool_use: true }, loaded_instances: [{ id: MODEL, config: { context_length: CONTEXT } }] }],
  });

  async function modelDoor(req, res) {
    const url = new URL(req.url, 'http://ghost');
    if (options.log) options.log(`${req.method} ${url.pathname}`);
    try {
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return await think(req, res);
      if (req.method === 'GET' && url.pathname === '/v1/models') return send(res, 200, { object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'mia-flow' }] });
      if (req.method === 'GET' && url.pathname === '/api/v1/models') return send(res, 200, models());
      if (req.method === 'POST' && url.pathname === '/api/v1/models/load') return send(res, 200, { type: 'llm', instance_id: MODEL, status: 'loaded' });
      return send(res, 404, { error: { message: 'Not here.' } });
    } catch (error) {
      if (!res.headersSent) send(res, 400, { error: { message: error.message } });
    }
  }

  // The connector's side: read what Mia is asking, and answer it.
  async function connectorDoor(req, res) {
    const url = new URL(req.url, 'http://ghost');
    try {
      if (req.method === 'GET' && url.pathname === '/next') {
        const until = Date.now() + Math.max(0, Math.min(110000, Number(url.searchParams.get('wait')) || 0));
        while (!oldest() && Date.now() < until) {
          await new Promise((resolve) => { const timer = setTimeout(resolve, Math.min(1000, until - Date.now())); waiters.add(() => { clearTimeout(timer); resolve(); }); });
        }
        const item = oldest();
        return send(res, 200, item ? { id: item.id, waiting: asked.size, body: item.body } : { waiting: 0 });
      }
      if (req.method === 'POST' && url.pathname === '/answer') {
        const body = await readJson(req);
        const item = asked.get(String(body.id || ''));
        if (!item) return send(res, 404, { error: 'Mia is no longer waiting for that answer.' });
        item.finish({ text: body.text, tool_calls: body.tool_calls });
        return send(res, 200, { ok: true, waiting: asked.size });
      }
      return send(res, 404, { error: 'Not here.' });
    } catch (error) {
      if (!res.headersSent) send(res, 400, { error: error.message });
    }
  }

  return { modelDoor, connectorDoor, waiting: () => asked.size };
}

export function startGhost(config = ghostSettings()) {
  // The log holds only which address was asked for, never what was said.
  const ghost = createGhost({ waitMs: config.waitMs, log: (line) => console.log(`${new Date().toISOString()} ${line}`) });
  fs.mkdirSync(path.dirname(config.socket), { recursive: true, mode: 0o700 });
  try { fs.unlinkSync(config.socket); } catch { /* no socket left behind */ }
  const model = http.createServer(ghost.modelDoor).listen(config.port, '127.0.0.1');
  const previous = process.umask(0o177);
  const connector = http.createServer(ghost.connectorDoor).listen(config.socket, () => process.umask(previous));
  return { ghost, model, connector };
}

if (import.meta.url === `file://${process.argv[1]}`) startGhost();
