import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const preReasoning = require('./pre-reasoning.js');
const { toolActivityLine } = require('./agent-activity.js');
const backendDir = path.dirname(new URL(import.meta.url).pathname);
const pluginDir = path.join(backendDir, 'hermes-plugins', 'mia-pre-reasoning');

// A stand-in engine with the real one's shape, so these tests run without
// torch: at least 5 lines make a trace, fewer raise the alarm, and the
// coverage check reports each form line the draft does not repeat.
const FAKE_ENGINE = `
calls = []
def _lines(form): return [line.strip() for line in form.splitlines() if line.strip()]
def analyze_form(form_text, *, checkpoint_path=None, device="auto"):
    calls.append(("analyze", device))
    lines = _lines(form_text)
    if len(lines) < 5:
        return {"alarm": "PRE-REASONING ALARM: INSUFFICIENT STRUCTURED BLOCKS", "trace": "--- PRE-REASONING ALARM ---"}
    return {"trace": "--- PRE-REASONING TRACE (V4) ---\\nROOT BLOCKERS:\\n  - " + lines[0]}
def pulse(form_text, response=None, *, checkpoint_path=None, device="auto"):
    calls.append(("pulse", device))
    gaps = [line for line in _lines(form_text) if line not in (response or "")]
    return {"status": "CONTINUE" if gaps else "COMPLETE", "gaps": gaps}
`;

const HARNESS = `
import importlib.util, json, sys
if sys.argv[2]:
    sys.path.insert(0, sys.argv[2])
spec = importlib.util.spec_from_file_location('mia_pre_reasoning', sys.argv[1] + '/__init__.py')
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
if not sys.argv[2]:
    plugin.REQUIRED_MODULES = ('mia_test_module_that_does_not_exist',)
hooks, tools = {}, {}
class Ctx:
    def register_hook(self, name, callback): hooks[name] = callback
    def register_tool(self, name, toolset, schema, handler, check_fn=None): tools[name] = (toolset, schema, handler, check_fn)
plugin.register(Ctx())
out = {"hooks": sorted(hooks), "tools": {name: tools[name][0] for name in tools}}
out["offered"] = tools['pre_reasoning'][3]()
if True:
    handler = tools['pre_reasoning'][2]
    out["results"] = [json.loads(handler(args, task_id='t')) for args in json.loads(sys.argv[3])]
    out["context"] = hooks['pre_llm_call'](session_id='s', user_message='hi')
    out["offeredAfter"] = tools['pre_reasoning'][3]()
    try:
        import pre_reasoning
        out["devices"] = sorted({device for _, device in pre_reasoning.calls})
    except (ImportError, AttributeError):
        out["devices"] = None
    out["schema"] = tools['pre_reasoning'][1]
print(json.dumps(out))
`;

function runPlugin({ engine, calls = [] }, t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-pre-reasoning-'));
  try {
    if (engine) {
      fs.mkdirSync(path.join(root, 'pre_reasoning'));
      fs.writeFileSync(path.join(root, 'pre_reasoning', '__init__.py'), engine === 'broken' ? 'raise ImportError("built for another Python")\n' : FAKE_ENGINE);
      for (const name of ['torch', 'safetensors']) {
        fs.mkdirSync(path.join(root, name));
        fs.writeFileSync(path.join(root, name, '__init__.py'), '');
      }
    }
    const run = spawnSync('python3', ['-c', HARNESS, pluginDir, engine ? root : '', JSON.stringify(calls)], { encoding: 'utf8' });
    if (run.error && run.error.code === 'ENOENT') { t.skip('python3 is not installed'); return null; }
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const FORM = ['A depends on B.', 'B depends on C.', 'Launch depends on A.', 'Speed conflicts with Cost.', 'Uptime must be at least 99.'].join('\n');

test('without the engine the tool is never offered and there is no reminder, so chats work as before', (t) => {
  const out = runPlugin({ engine: false }, t);
  if (!out) return;
  // Still registered, so the toolset Mia's profiles name always exists.
  assert.deepEqual(out.tools, { pre_reasoning: 'mia_pre_reasoning' });
  assert.equal(out.offered, false);
  assert.equal(out.context, null);
});

test('with the engine the plugin offers the tool and reminds the agent every turn', (t) => {
  const out = runPlugin({ engine: true, calls: [{ form: FORM }] }, t);
  if (!out) return;
  assert.deepEqual(out.hooks, ['pre_llm_call']);
  assert.deepEqual(out.tools, { pre_reasoning: 'mia_pre_reasoning' });
  assert.equal(out.offered, true);
  assert.equal(out.schema.name, preReasoning.TOOL);
  assert.match(out.context.context, /call the pre_reasoning tool/);
  assert.match(out.context.context, /Never show the form or the trace/);
  assert.equal(out.results[0].ok, true);
  assert.match(out.results[0].trace, /ROOT BLOCKERS/);
  assert.deepEqual(out.devices, ['cpu']);
});

test('a draft is checked against the form and the gaps come back', (t) => {
  const out = runPlugin({ engine: true, calls: [{ form: FORM, draft: 'A depends on B.' }, { form: FORM, draft: FORM }] }, t);
  if (!out) return;
  assert.equal(out.results[0].status, 'CONTINUE');
  assert.equal(out.results[0].gaps.length, 4);
  assert.equal(out.results[1].status, 'COMPLETE');
  assert.deepEqual(out.results[1].gaps, []);
});

test('a short form, a wrong shape or an oversized form is refused with an error, never a trace', (t) => {
  const out = runPlugin({ engine: true, calls: [
    { form: 'A depends on B.' }, {}, { form: 7 }, { form: FORM, extra: 1 }, { form: 'x'.repeat(8001) }, { form: FORM, draft: 5 },
  ] }, t);
  if (!out) return;
  for (const result of out.results) {
    assert.equal(typeof result.error, 'string');
    assert.equal(result.trace, undefined);
    assert.equal(result.ok, undefined);
  }
  assert.match(out.results[0].error, /at least 5 valid statements/);
});

test('an engine that is installed but cannot load answers with an error and stops the reminder', (t) => {
  const out = runPlugin({ engine: 'broken', calls: [{ form: FORM }] }, t);
  if (!out) return;
  assert.deepEqual(out.tools, { pre_reasoning: 'mia_pre_reasoning' });
  assert.equal(out.offered, true);
  assert.deepEqual(out.results, [{ error: 'pre-reasoning is unavailable; answer without it' }]);
  assert.equal(out.context, null);
  assert.equal(out.offeredAfter, false);
});

test('the reply is labelled only after a check that worked', () => {
  const done = (name, result) => ['tool.complete', { name, result: JSON.stringify(result) }];
  const cases = [
    [[['tool.start', { name: 'pre_reasoning' }]], {}],
    [[done('pre_reasoning', { error: 'the form needs at least 5 valid statements' })], {}],
    [[done('terminal', { ok: true })], {}],
    [[['message.delta', { text: 'pre_reasoning' }]], {}],
    [[done('pre_reasoning', { ok: true, trace: 'ROOT BLOCKERS' })], { reasoningBoosted: true }],
    [[done('pre_reasoning', { error: 'x' }), done('pre_reasoning', { ok: true, trace: 't' })], { reasoningBoosted: true }],
  ];
  for (const [events, expected] of cases) {
    const tracker = preReasoning.tracker();
    for (const [type, payload] of events) tracker.onEvent(type, payload);
    assert.deepEqual(tracker.metadata(), expected, JSON.stringify(events));
  }
});

test('the check shows in chat as a label and a plain step, never as the form or the trace', () => {
  const line = toolActivityLine('tool.complete', {
    name: 'pre_reasoning', args: { form: 'SECRETFORM depends on B.' }, result: JSON.stringify({ ok: true, trace: 'SECRETTRACE' }),
  });
  assert.doesNotMatch(String(line), /SECRETFORM|SECRETTRACE/);
  const app = fs.readFileSync(path.join(backendDir, '..', 'frontend', 'app.js'), 'utf8');
  assert.match(app, /reasoningBoosted: \(event\.senderType === 'agent' \|\| event\.senderType === 'bot'\) && !!\(event\.metadata && event\.metadata\.reasoningBoosted === true\)/);
  assert.match(app, /<div class="chat-msg-boost">Reasoning boosted<\/div>/);
  assert.equal(preReasoning.LABEL, 'Reasoning boosted');
});

test('the plugin makes no network calls and writes no files', () => {
  const source = fs.readFileSync(path.join(pluginDir, '__init__.py'), 'utf8');
  assert.doesNotMatch(source, /\b(urllib|requests|httpx|socket|subprocess|open\(|os\.)/);
  const manifest = fs.readFileSync(path.join(pluginDir, 'plugin.yaml'), 'utf8');
  const provenance = JSON.parse(fs.readFileSync(path.join(pluginDir, 'MIAOS_PLUGIN_PROVENANCE.json'), 'utf8'));
  assert.match(manifest, new RegExp(`^version: "${provenance.version.replaceAll('.', '\\.')}"$`, 'm'));
});
