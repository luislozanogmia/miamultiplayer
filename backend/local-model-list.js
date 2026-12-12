'use strict';

// The runtime's model list never asks a local model address (LM Studio) what
// it has loaded, so a connected one shows no models and can't be chosen. This
// asks that address itself and fills the row in. The address is this machine's
// own; nothing is sent to it but the question.
const DEFAULT_ADDRESS = 'http://127.0.0.1:1234';

async function withLocalModels(payload, { fetcher = fetch, address = process.env.LM_BASE_URL || DEFAULT_ADDRESS } = {}) {
  const rows = payload && Array.isArray(payload.providers) ? payload.providers : [];
  const row = rows.find((entry) => entry && (entry.slug || entry.id) === 'lmstudio' && entry.authenticated !== false
    && !(Array.isArray(entry.models) && entry.models.length));
  if (!row) return payload;
  try {
    const root = String(address).replace(/\/+$/, '').replace(/\/(api\/v1|api|v1)$/, '');
    const answer = await fetcher(`${root}/api/v1/models`, { signal: AbortSignal.timeout(2000) });
    const data = await answer.json();
    const models = (Array.isArray(data && data.models) ? data.models : [])
      .filter((model) => model && String(model.type || '').toLowerCase() !== 'embedding')
      .map((model) => String(model.key || model.id || '').trim())
      .filter(Boolean);
    if (models.length) row.models = Array.from(new Set(models));
  } catch {
    // Nothing is listening there: the row stays empty, as before.
  }
  return payload;
}

module.exports = { withLocalModels };
