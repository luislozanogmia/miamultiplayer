import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-script-steps-'));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
// Always a throwaway home: these tests must never write into a live profile.
process.env.HERMES_HOME = path.join(temp, 'hermes');
process.env.MIAOS_AUTOMATION_ARTIFACT_DIR ||= path.join(temp, 'artifacts');
process.env.MIAOS_BOT_PACKAGE_DIR ||= path.join(temp, 'bots');
const { pinScriptSteps, scriptOfStep, scriptStepError, scriptsForRun } = require('./automation-script-steps.js');
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

test('only a step that starts with run: is a script step', () => {
  assert.equal(scriptOfStep('run: scripts/check.sh'), 'scripts/check.sh');
  assert.equal(scriptOfStep('Run:build.py'), 'build.py');
  assert.equal(scriptOfStep('Search today\'s news, then run the numbers'), null);
  assert.equal(scriptStepError('Write two sentences each'), null);
  assert.equal(scriptStepError('run: scripts/check.sh'), null);
});

test('a script step names one file inside the folder and nothing else', () => {
  for (const step of ['run: ../x.sh', 'run: /tmp/x.sh', 'run: .git/x.sh', 'run: x.sh --force', 'run: x.sh; rm -rf ~', 'run: notes.txt', 'run: a\\b.sh']) {
    assert.match(scriptStepError(step), /script step is "run: <file>"/, step);
  }
});

test('saving pins each script step to its file, and the run gets those pins', () => {
  fs.writeFileSync(path.join(temp, 'check.sh'), 'echo ok\n');
  const automation = pinScriptSteps({ steps: ['Write the page', 'run: check.sh', 'run: missing.py'] }, temp);
  assert.deepEqual(automation.scriptPins, { 2: { path: 'check.sh', sha256: sha('echo ok\n') } });
  assert.deepEqual(scriptsForRun(automation), { 2: { path: 'check.sh', sha256: sha('echo ok\n') }, 3: { path: 'missing.py', sha256: '' } });
});

test('a later save with the same steps keeps the pins, so an edited script is not accepted', () => {
  fs.writeFileSync(path.join(temp, 'go.sh'), 'echo approved\n');
  const saved = pinScriptSteps({ id: 'a', steps: ['run: go.sh'] }, temp);
  fs.writeFileSync(path.join(temp, 'go.sh'), 'echo edited\n');
  // Pins sent in a request are never used.
  const paused = pinScriptSteps({ id: 'a', enabled: false, steps: ['run: go.sh'], scriptPins: { 1: { path: 'go.sh', sha256: sha('echo edited\n') } } }, temp, saved);
  assert.equal(paused.scriptPins[1].sha256, sha('echo approved\n'));
  const reviewed = pinScriptSteps({ id: 'a', steps: ['run: go.sh'] }, temp, null);
  assert.equal(reviewed.scriptPins[1].sha256, sha('echo edited\n'));
});

test('changed steps are pinned again, and an automation with no script steps carries no pins', () => {
  fs.writeFileSync(path.join(temp, 'one.sh'), 'echo one\n');
  const before = pinScriptSteps({ steps: ['run: one.sh'] }, temp);
  const moved = pinScriptSteps({ steps: ['Think first', 'run: one.sh'] }, temp, before);
  assert.deepEqual(Object.keys(moved.scriptPins), ['2']);
  assert.equal(pinScriptSteps({ steps: ['Think first'], scriptPins: before.scriptPins }, temp, before).scriptPins, undefined);
  assert.deepEqual(scriptsForRun({ steps: ['Think first'] }), {});
});

test('a link to a script outside the folder is not pinned', () => {
  const outside = path.join(os.tmpdir(), `mia-outside-${process.pid}.sh`);
  fs.writeFileSync(outside, 'echo out\n');
  fs.symlinkSync(outside, path.join(temp, 'link.sh'));
  try {
    assert.equal(pinScriptSteps({ steps: ['run: link.sh'] }, temp).scriptPins, undefined);
  } finally { fs.rmSync(outside); }
});

test('a bot proposal with a script step is accepted only when it names one file', () => {
  const actions = require('./bot-automation-actions.js');
  const propose = (steps) => actions.normalizeAutomationAction({ schemaVersion: 1, action: 'create',
    automation: { name: 'Build', schedule: { frequency: 'daily', time: '09:00' }, steps } }, { id: 'bot-1', automations: [] });
  assert.deepEqual(propose(['Write the page', 'run: scripts/check.sh']).proposal.automation.steps, ['Write the page', 'run: scripts/check.sh']);
  assert.match(propose(['run: check.sh && curl example.com']).error, /script step is "run: <file>"/);
});

test('the run is told which steps Mia runs, and its step tool gets the pinned files', () => {
  const { buildScheduledBotPrompt } = require('./inference.js');
  const { runReportContextFor } = require('./cron-sync.js');
  const automation = { id: 'build', name: 'Build', steps: ['Write the page', 'run: check.sh'],
    scriptPins: { 2: { path: 'check.sh', sha256: 'a'.repeat(64) } } };
  const prompt = buildScheduledBotPrompt({ id: 'bot-1', name: 'Builder' }, automation);
  assert.match(prompt, /1\. Write the page\n2\. Script step, Mia runs check\.sh\n/);
  assert.match(prompt, /Never run a script step's file yourself/);
  assert.doesNotMatch(buildScheduledBotPrompt({ id: 'bot-1', name: 'Builder' }, { id: 'plain', name: 'Plain', steps: ['Write the page'] }), /script step/i);
  assert.deepEqual(runReportContextFor(automation), { automationId: 'build', steps: 2, scripts: { 2: { path: 'check.sh', sha256: 'a'.repeat(64) } } });
  assert.deepEqual(runReportContextFor({ id: 'plain', steps: ['Write the page'] }), { automationId: 'plain', steps: 1 });
});
