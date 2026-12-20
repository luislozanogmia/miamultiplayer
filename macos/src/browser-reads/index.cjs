// Internal Electron adapter. The host resolves the caller and tab before dispatch.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const page = readFileSync(join(__dirname, 'vendor/changes_page.js'), 'utf8');
require('./vendor/changes_store.js');
const Store = globalThis.GhostChangesStore;

module.exports = function makeReader() {
  const store = new Store();
  const watched = new WeakSet();
  return async function read({ tab, params, identity, execute, error }) {
    const { selector = '', max_chars = 4000, baseline_id, version } = params;
    if (
      !Number.isInteger(params.tab_id) ||
      params.tab_id !== tab.id ||
      typeof selector !== 'string' ||
      selector.length > 2048 ||
      !Number.isInteger(max_chars) ||
      max_chars < 1 ||
      max_chars > 100000 ||
      (baseline_id !== undefined && (typeof baseline_id !== 'string' || baseline_id.length > 128)) ||
      (version !== undefined && (!Number.isSafeInteger(version) || version < 1))
    ) {
      throw error('INVALID_PARAMS', 'Invalid changes read parameters.');
    }
    const wc = tab.view.webContents;
    if (!watched.has(wc)) {
      watched.add(wc);
      const invalidate = () => store.invalidateTab(tab.id);
      wc.once('destroyed', invalidate);
      wc.on('did-start-navigation', (_event, _url, _same, main) => {
        if (main !== false) invalidate();
      });
    }
    const key = createHash('sha256')
      .update(JSON.stringify([tab.id, identity, selector, max_chars]))
      .digest('hex');
    const url = wc.getURL();
    const generation = tab.sequence;
    const current = () =>
      !wc.isDestroyed() &&
      tab.view?.webContents === wc &&
      tab.sequence === generation &&
      wc.getURL() === url &&
      !wc.isLoadingMainFrame();
    if (!/^https?:/.test(url)) throw error('UNREADABLE_PAGE', 'Expected an HTTP(S) page.');
    const options = JSON.stringify({ selector: selector || null, max_chars });
    try {
      return await store.read(
        key,
        tab.id,
        async () => {
          if (!current()) throw Error('PAGE_LOADING: page changed or is busy');
          const result = await execute(
            tab,
            page +
              '\n' +
              `(() => {
          try { return { value: globalThis.__ghostChanges.snapshot(${options}) }; }
          catch (err) { return { error: err.message }; }
        })()`,
            true,
          );
          if (!current()) throw Error('TAB_NAVIGATED: page changed');
          if (result.error) throw Error(result.error);
          if (result.value.url !== url) throw Error('TAB_NAVIGATED: URL changed');
          return result.value;
        },
        { baseline_id, version },
      );
    } catch (err) {
      throw error(/^([A-Z_]+):/.exec(err.message)?.[1] || 'BROWSER_ERROR', err.message);
    }
  };
};
