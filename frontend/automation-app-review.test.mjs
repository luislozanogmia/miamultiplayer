import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

createRequire(import.meta.url)('./automation-app-review.js');
const review = globalThis.MiaAutomationAppReview;

test('an upgrade review opens Mia, while Later leaves app approval pending', async () => {
  let overlay = null;
  const buttons = {
    mia: { addEventListener(_event, handler) { this.click = handler; }, focus() {} },
    later: { addEventListener(_event, handler) { this.click = handler; } },
  };
  globalThis.document = {
    createElement() { return {
      setAttribute() {}, appendChild() {}, remove() { overlay = null; },
      querySelector(selector) { return selector.includes('later') ? buttons.later : buttons.mia; },
    }; },
    body: { appendChild(node) { overlay = node; } },
    querySelector() { return overlay; },
    addEventListener() {}, removeEventListener() {},
  };
  const requests = [], opened = [];
  review.showOnce({
    api: (url) => { requests.push(url); return Promise.resolve({ status: 200, data: { state: 'review', count: 2 } }); },
    reviewWithMia: (count) => opened.push(count),
  });
  await new Promise(setImmediate);
  assert.deepEqual(requests, ['/api/automation-app-review']);
  assert.ok(overlay);
  buttons.mia.click();
  assert.deepEqual(opened, [2]);
  assert.equal(overlay, null);
  review.showOnce({ workspaceKey: 'company-a', api: (url) => {
    requests.push(url); return Promise.resolve({ status: 200, data: { state: 'review', count: 1 } });
  }, reviewWithMia: (count) => opened.push(count) });
  await new Promise(setImmediate);
  assert.ok(overlay, 'a second workspace receives its own upgrade review');
  buttons.later.click();
  assert.deepEqual(opened, [2], 'Later does not grant access or open Mia');
});

test('the automation editor isolates a wake choice while allowing multiple scheduled apps', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('./app.js', import.meta.url), 'utf8');
  const handler = runInNewContext(source.slice(source.indexOf('  function enforceWakeSelection('),
    source.indexOf('  function renderAutomationDetailPane(')) + '\nenforceWakeSelection');
  assert.match(source, /grantChoices\.onchange = enforceWakeSelection/);
  const choices = ['@team:notes', 'personal', '@wake:notes', '@wake:calendar'].map(value => ({ value, checked: false }));
  function select(index) {
    choices[index].checked = true;
    handler({ target: choices[index], currentTarget: { querySelectorAll: () => choices } });
    return choices.filter(c => c.checked).map(c => c.value);
  }
  select(0);
  assert.deepEqual(select(1), ['@team:notes', 'personal']);
  assert.deepEqual(select(2), ['@wake:notes']);
  assert.deepEqual(select(3), ['@wake:calendar']);
  assert.deepEqual(select(0), ['@team:notes']);
});
