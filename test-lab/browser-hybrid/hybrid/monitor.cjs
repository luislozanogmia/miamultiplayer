const assert = require('node:assert/strict');

module.exports = async function monitor(browser, tab_id, origin) {
  const actor_session = 'fixture-a';
  const status = () => browser.protocol('status', { actor_session });
  await assert.rejects(browser.protocol('status'), { code: 'BROWSER_ACTOR_UNAVAILABLE' });
  const current = await status();
  assert.ok(current.capabilities.includes('read_changes_v1'));
  assert.equal(current.active_tab_id, tab_id);
  const wc = browser.visiblePage().webContents;
  assert.equal(wc.getURL(), origin + '/text');
  const local = (code) => wc.executeJavaScriptInIsolatedWorld(707, [{ code }]);
  const focus = () => local('[document.activeElement.id, scrollY, document.querySelector("#entry").value]');
  const before = await focus();
  const args = { actor_session, tab_id, selector: '#updates', max_chars: 100000 };
  const changes = { ...args, mode: 'changes' };
  const read = (params) => browser.protocol('read', params);
  const bytes = (result) => Buffer.byteLength(JSON.stringify(result));
  const records = new Map();
  const samples = [];
  let cursor = {};
  async function check(expected) {
    const full = await read(args);
    const result = await read({ ...changes, ...cursor });
    assert.equal(result.status, expected);
    for (const record of result.removals || []) records.delete(record.id);
    for (const record of [...(result.additions || []), ...(result.edits || [])])
      records.set(record.id, record.text);
    const actual = await local('Array.from(document.querySelectorAll("#updates p"), p => p.textContent)');
    assert.deepEqual([...records.values()], actual);
    assert.ok(full.text.includes(actual.at(-1)));
    samples.push({ expected, full: bytes(full), changes: bytes(result) });
    cursor = { baseline_id: result.baseline_id, version: result.version };
    return result;
  }
  await check('reset');
  const other = await read({ ...changes, ...cursor, actor_session: 'fixture-b' });
  assert.equal(other.status, 'reset');
  assert.notEqual(other.baseline_id, cursor.baseline_id);
  for (let i = 0; i < 10; i++) await check('no_changes');
  await local('document.querySelector("#row55").textContent="Updated record."');
  assert.equal((await check('changes')).edits.length, 1);
  await local('document.querySelector("#row99").remove()');
  assert.equal((await check('changes')).removals.length, 1);
  await local('document.querySelector("#updates").setAttribute("aria-busy","true")');
  await assert.rejects(read({ ...changes, ...cursor }), /PAGE_LOADING/);
  await local('document.querySelector("#updates").removeAttribute("aria-busy")');
  await check('no_changes');
  await assert.rejects(read({ ...changes, tab_id: undefined }), /Invalid changes/);
  await assert.rejects(read({ ...changes, actor_id: 'unbound' }), /trusted coordinator/);
  await assert.rejects(read({ ...args, mode: 'unsupported' }), { code: 'INVALID_MODE' });
  await assert.rejects(read({ ...changes, ...cursor, max_chars: 1 }), /READ_TOO_LARGE/);
  await check('no_changes');
  const stale = await read({ ...changes, ...cursor, version: 1 });
  assert.equal(stale.status, 'reset');
  assert.equal(stale.reset_reason, 'baseline_mismatch');
  cursor = { baseline_id: stale.baseline_id, version: stale.version };
  assert.deepEqual(await focus(), before);
  console.table(samples);
  return async () => {
    const active = (await status()).active_tab_id;
    assert.notEqual(active, tab_id);
    await check('no_changes');
    assert.equal((await status()).active_tab_id, active);
    console.log('Background read kept the animation tab active');
  };
};
