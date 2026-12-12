'use strict';

// MCP as one of Mia's models: the thinking comes from an assistant such as
// Claude or ChatGPT on the other end of the Flow connector
// (modules/mia-flow-mcp). The runtime knows this only as a local model
// address (its LM Studio provider), and its model list never asks that
// address what it has. So Mia asks it herself, shows what answers under the
// name MCP, and gives the runtime its own name for it when a run starts.
const MCP_PROVIDER = 'mcp';
const RUNTIME_PROVIDER = 'lmstudio';
const DEFAULT_ADDRESS = 'http://127.0.0.1:1234';

const runtimeProvider = (provider) => (String(provider || '').trim().toLowerCase() === MCP_PROVIDER ? RUNTIME_PROVIDER : provider);

// The runtime's local-model row becomes the MCP row, with the models the
// address has right now. With no assistant connected nothing answers there,
// and MCP is not offered.
async function withMcpProvider(payload, { fetcher = fetch, address = process.env.LM_BASE_URL || DEFAULT_ADDRESS } = {}) {
  const rows = payload && Array.isArray(payload.providers) ? payload.providers : [];
  const index = rows.findIndex((entry) => entry && (entry.slug || entry.id) === RUNTIME_PROVIDER);
  if (index === -1) return payload;
  const row = rows[index];
  rows.splice(index, 1);
  if (row.authenticated === false) return payload;
  try {
    const root = String(address).replace(/\/+$/, '').replace(/\/(api\/v1|api|v1)$/, '');
    const answer = await fetcher(`${root}/api/v1/models`, { signal: AbortSignal.timeout(2000) });
    const data = await answer.json();
    const models = (Array.isArray(data && data.models) ? data.models : [])
      .filter((model) => model && String(model.type || '').toLowerCase() !== 'embedding')
      .map((model) => String(model.key || model.id || '').trim())
      .filter(Boolean);
    if (models.length) rows.push({ slug: MCP_PROVIDER, name: 'MCP', authenticated: true, models: Array.from(new Set(models)) });
  } catch {
    // No assistant is connected.
  }
  return payload;
}

module.exports = { MCP_PROVIDER, RUNTIME_PROVIDER, runtimeProvider, withMcpProvider };
