import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { withLocalModels } = createRequire(import.meta.url)('./local-model-list.js');

const answering = (body, seen = []) => async (url) => { seen.push(url); return { json: async () => body }; };

test('a connected local model address with no models listed is asked what it has', async () => {
  const seen = [];
  const payload = { providers: [{ slug: 'lmstudio', authenticated: true, models: [] }, { slug: 'openrouter', authenticated: true, models: ['a'] }] };
  await withLocalModels(payload, { address: 'http://127.0.0.1:1234/v1', fetcher: answering({ models: [{ type: 'llm', key: 'assistant' }, { type: 'embedding', key: 'embed' }, { type: 'llm', key: 'assistant' }] }, seen) });
  assert.deepEqual(seen, ['http://127.0.0.1:1234/api/v1/models']);
  assert.deepEqual(payload.providers[0].models, ['assistant']);
  assert.deepEqual(payload.providers[1].models, ['a']);
});

test('it is left alone when not connected, already listed, or nothing answers', async () => {
  const never = async () => { throw new Error('should not be asked'); };
  const off = { providers: [{ slug: 'lmstudio', authenticated: false, models: [] }] };
  assert.deepEqual((await withLocalModels(off, { fetcher: never })).providers[0].models, []);
  const listed = { providers: [{ slug: 'lmstudio', authenticated: true, models: ['x'] }] };
  assert.deepEqual((await withLocalModels(listed, { fetcher: never })).providers[0].models, ['x']);
  const down = { providers: [{ slug: 'lmstudio', authenticated: true, models: [] }] };
  assert.deepEqual((await withLocalModels(down, { fetcher: async () => { throw new Error('refused'); } })).providers[0].models, []);
  assert.equal(await withLocalModels(null, { fetcher: never }), null);
});
