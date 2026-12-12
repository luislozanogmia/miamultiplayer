import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { withMcpProvider, runtimeProvider } = createRequire(import.meta.url)('./mcp-model.js');

const answering = (body, seen = []) => async (url) => { seen.push(url); return { json: async () => body }; };

test('with an assistant connected, the local model address is offered as MCP', async () => {
  const seen = [];
  const payload = { providers: [{ slug: 'lmstudio', authenticated: true, models: [] }, { slug: 'openrouter', authenticated: true, models: ['a'] }] };
  await withMcpProvider(payload, { address: 'http://127.0.0.1:1234/v1', fetcher: answering({ models: [{ type: 'llm', key: 'assistant' }, { type: 'embedding', key: 'embed' }, { type: 'llm', key: 'assistant' }] }, seen) });
  assert.deepEqual(seen, ['http://127.0.0.1:1234/api/v1/models']);
  assert.deepEqual(payload.providers, [
    { slug: 'openrouter', authenticated: true, models: ['a'] },
    { slug: 'mcp', name: 'MCP', authenticated: true, models: ['assistant'] },
  ]);
});

test('MCP is not offered when the address is not connected or nothing answers, and the local name never shows', async () => {
  const never = async () => { throw new Error('should not be asked'); };
  const off = { providers: [{ slug: 'lmstudio', authenticated: false, models: [] }] };
  assert.deepEqual((await withMcpProvider(off, { fetcher: never })).providers, []);
  const down = { providers: [{ slug: 'lmstudio', authenticated: true, models: [] }] };
  assert.deepEqual((await withMcpProvider(down, { fetcher: async () => { throw new Error('refused'); } })).providers, []);
  const none = { providers: [{ slug: 'openrouter', models: ['a'] }] };
  assert.deepEqual((await withMcpProvider(none, { fetcher: never })).providers, [{ slug: 'openrouter', models: ['a'] }]);
  assert.equal(await withMcpProvider(null, { fetcher: never }), null);
});

test('the runtime is told its own name for MCP, and every other provider is unchanged', () => {
  assert.equal(runtimeProvider('mcp'), 'lmstudio');
  assert.equal(runtimeProvider('MCP'), 'lmstudio');
  assert.equal(runtimeProvider('openrouter'), 'openrouter');
  assert.equal(runtimeProvider(undefined), undefined);
});
