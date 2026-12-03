import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const PLUGIN = path.join(path.dirname(new URL(import.meta.url).pathname), 'hermes-plugins', 'mia-copies');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-copies-'));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

// Hermes is the outside boundary: a fake subagent lifecycle launches children
// the way Hermes does (the subagent_start hook fires inside launch, before the
// child runs), and each child's states are scripted. Mia's backend is the
// other boundary: what the plugin posts is recorded and answered from the
// request. The clock only moves when the plugin sleeps. The plugin itself is
// the real file, loaded and called the way Hermes does.
const HARNESS = `
import importlib.util, json, sys, time, types
request = json.loads(sys.stdin.read())
clock = [0.0]
time.monotonic = lambda: clock[0]
def sleep(seconds): clock[0] += seconds
time.sleep = sleep

class Parent: pass
parent = [None]
class SubagentLaunchRequest:
    def __init__(self, **kwargs): self.kwargs = kwargs
lifecycle_module = types.ModuleType("agent.subagent_lifecycle")
lifecycle_module.get_active_subagent_parent = lambda: parent[0]
lifecycle_module.SubagentLaunchRequest = SubagentLaunchRequest
agent = types.ModuleType("agent"); agent.subagent_lifecycle = lifecycle_module
sys.modules["agent"] = agent; sys.modules["agent.subagent_lifecycle"] = lifecycle_module

spec = importlib.util.spec_from_file_location("mia_copies", request["plugin"] + "/__init__.py")
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)

posts, launches, cancels, tools, hooks = [], [], [], {}, {}
def post(path, body, timeout=20):
    posts.append({"path": path, "body": body})
    answer = request["backend"].get(path)
    if isinstance(answer, list): answer = answer.pop(0) if answer else None
    if path == "/copies/done" and answer == "number": return {"ok": True, "summaryId": "sum_%012x" % body["index"]}
    return answer
module._post = post

class State:
    def __init__(self, value): self.value = value
class Status:
    def __init__(self, state): self.state = State(state)
class Result:
    def __init__(self, child): self.summary = child.get("summary"); self.error_message = child.get("error")
class Lifecycle:
    def launch(self, launch_request):
        child = request["children"][len(launches)]
        launches.append(launch_request.kwargs)
        if child.get("launchError"): raise RuntimeError(child["launchError"])
        hooks["subagent_start"](child_session_id=child["session"], child_subagent_id="sa-" + child["session"], parent_session_id="live")
        return child
    def status(self, child):
        if child.get("cancelled"): return Status("CANCELLED")
        states = child["states"]
        return Status(states.pop(0) if len(states) > 1 else states[0])
    def result(self, child): return Result(child)
    def cancel(self, child, reason=""):
        child["cancelled"] = True
        cancels.append({"session": child["session"], "reason": reason})
class Ctx:
    subagent_lifecycle = Lifecycle()
    def register_tool(self, **kwargs): tools[kwargs["name"]] = kwargs
    def register_hook(self, name, handler): hooks[name] = handler
module.register(Ctx())

results = []
for step in request["steps"]:
    if "parent" in step:
        if step["parent"] is None: parent[0] = None
        else:
            parent[0] = Parent(); parent[0].session_id = step["parent"]["session"]; parent[0]._delegate_depth = step["parent"].get("depth", 0)
    elif "hook" in step:
        results.append(hooks[step["hook"]](**step["kwargs"]))
    else:
        results.append(json.loads(tools[step["tool"]]["handler"](step["args"], **step.get("kwargs", {}))))
print(json.dumps({"results": results, "posts": posts, "launches": launches, "cancels": cancels, "clock": clock[0],
    "tools": {name: {"toolset": tool["toolset"], "schema": tool["schema"]["name"]} for name, tool in tools.items()}, "hooks": sorted(hooks)}))
`;
fs.writeFileSync(path.join(temp, 'harness.py'), HARNESS);

function run({ steps, backend = {}, children = [] }) {
  const child = spawnSync('python3', ['-I', path.join(temp, 'harness.py')], {
    input: JSON.stringify({ plugin: PLUGIN, steps, backend, children }), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split('\n').pop());
}

const bot = { parent: { session: 'live' } };
const planned = (count, writer = false) => ({ ok: true, runId: 'run_aaaaaaaaaaaa', context: 'The briefing', copies: ['B', 'C', 'D'].slice(0, count).map((letter, index) => ({
  index, label: `Scout · copy ${letter}`, task: `Part ${letter}`, writer: writer && index === 0,
  goal: `Goal ${letter}`, correlationId: `run_aaaaaaaaaaaa-${letter}` })) });
const linked = { ok: true };
const tasks = { tasks: [{ task: 'Part B' }, { task: 'Part C' }] };
const fork = { tool: 'fork_task', args: tasks };

test('the plugin registers the three copies tools and the two hooks', () => {
  const out = run({ steps: [] });
  assert.deepEqual(out.tools, {
    fork_task: { toolset: 'mia_copies', schema: 'fork_task' },
    fork_wait: { toolset: 'mia_copies', schema: 'fork_wait' },
    copies_read: { toolset: 'mia_copies', schema: 'copies_read' },
  });
  assert.deepEqual(out.hooks, ['pre_tool_call', 'subagent_start']);
});

test('fork_task launches the copies Mia planned, ties each to the bot before it runs, and hands back their summaries', () => {
  const out = run({
    steps: [bot, fork],
    backend: { '/copies/start': planned(2), '/copies/linked': linked, '/copies/done': 'number' },
    children: [{ session: 'child-b', states: ['RUNNING', 'SUCCEEDED'], summary: 'B found it.' },
      { session: 'child-c', states: ['RUNNING', 'RUNNING', 'FAILED'], summary: '', error: 'The site was down.' }],
  });
  assert.deepEqual(out.launches, [
    { goal: 'Goal B', context: 'The briefing', correlation_id: 'run_aaaaaaaaaaaa-B' },
    { goal: 'Goal C', context: 'The briefing', correlation_id: 'run_aaaaaaaaaaaa-C' },
  ], 'only goal, context and correlation id: the copy keeps the bot\'s tools and model');
  assert.deepEqual(out.posts.map((post) => post.path), ['/copies/start', '/copies/linked', '/copies/linked', '/copies/done', '/copies/done']);
  assert.deepEqual(out.posts[0].body, { sessionId: 'live', tasks: tasks.tasks });
  assert.deepEqual(out.posts[1].body, { runId: 'run_aaaaaaaaaaaa', index: 0, childSessionId: 'child-b', childSubagentId: 'sa-child-b' });
  assert.deepEqual(out.posts[3].body, { runId: 'run_aaaaaaaaaaaa', index: 0, state: 'SUCCEEDED', summary: 'B found it.' });
  assert.deepEqual(out.posts[4].body, { runId: 'run_aaaaaaaaaaaa', index: 1, state: 'FAILED', summary: 'The site was down.' });
  assert.deepEqual(out.cancels, []);
  const [answer] = out.results;
  assert.equal(answer.ok, true);
  assert.equal(answer.run_id, 'run_aaaaaaaaaaaa');
  assert.deepEqual(answer.copies, [
    { copy: 'Scout · copy B', task: 'Part B', state: 'succeeded', summary: 'B found it.', summary_id: 'sum_000000000000' },
    { copy: 'Scout · copy C', task: 'Part C', state: 'failed', summary: 'The site was down.', summary_id: 'sum_000000000001' },
  ]);
  assert.equal(answer.still_running, undefined);
  assert.match(answer.next, /All copies finished/);
});

test('a copy cannot make copies, and nothing runs without the bot\'s own session', () => {
  const out = run({
    steps: [{ parent: { session: 'child-b', depth: 1 } }, fork, { parent: null }, fork],
    backend: { '/copies/start': planned(2) },
  });
  assert.match(out.results[0].message, /A copy cannot make copies/);
  assert.match(out.results[1].message, /Copies are not available right now/);
  assert.deepEqual(out.posts, []);
  assert.deepEqual(out.launches, []);
});

test('Mia\'s refusal is passed to the bot and nothing is launched; no answer from Mia launches nothing either', () => {
  const out = run({
    steps: [bot, fork, fork],
    backend: { '/copies/start': [{ ok: false, message: 'You may run at most 3 copies at once and you asked for 4.' }, null] },
  });
  assert.deepEqual(out.results, [
    { ok: false, message: 'You may run at most 3 copies at once and you asked for 4.' },
    { ok: false, message: 'Copies are not available right now. Do the work yourself, one part at a time.' },
  ]);
  assert.deepEqual(out.launches, []);
});

test('a copy Mia could not tie to the bot is stopped before it does anything', () => {
  const out = run({
    steps: [bot, fork],
    backend: { '/copies/start': planned(2), '/copies/linked': [linked, { ok: false }], '/copies/done': 'number' },
    children: [{ session: 'child-b', states: ['SUCCEEDED'], summary: 'B found it.' }, { session: 'child-c', states: ['RUNNING'] }],
  });
  assert.deepEqual(out.cancels, [{ session: 'child-c', reason: 'Mia could not register this copy.' }]);
  assert.deepEqual(out.results[0].copies.map((copy) => copy.state), ['succeeded', 'cancelled']);
});

test('a copy that could not start is reported as failed and the others still run', () => {
  const out = run({
    steps: [bot, fork],
    backend: { '/copies/start': planned(2), '/copies/linked': linked, '/copies/done': 'number' },
    children: [{ session: 'child-b', launchError: 'too many children' }, { session: 'child-c', states: ['SUCCEEDED'], summary: 'C found it.' }],
  });
  const failed = out.posts.find((post) => post.path === '/copies/done' && post.body.index === 0);
  assert.deepEqual(failed.body, { runId: 'run_aaaaaaaaaaaa', index: 0, state: 'FAILED', summary: 'This copy could not start: too many children' });
  assert.deepEqual(out.results[0].copies.map((copy) => [copy.state, copy.summary]), [
    ['failed', 'This copy could not start: too many children'], ['succeeded', 'C found it.']]);
  assert.equal(out.posts.filter((post) => post.path === '/copies/done').length, 2, 'each copy is reported once');
});

test('copies that need longer are waited for with fork_wait, by their own bot only', () => {
  const slow = { session: 'child-c', states: [...Array(400).fill('RUNNING'), 'SUCCEEDED'], summary: 'C found it.' };
  const out = run({
    steps: [bot, fork, { tool: 'fork_wait', args: { run_id: 'run_aaaaaaaaaaaa' } }, { parent: { session: 'other' } },
      { tool: 'fork_wait', args: { run_id: 'run_aaaaaaaaaaaa' } }, bot, { tool: 'fork_wait', args: { run_id: 'run_aaaaaaaaaaaa' } }],
    backend: { '/copies/start': planned(2), '/copies/linked': linked, '/copies/done': 'number' },
    children: [{ session: 'child-b', states: ['SUCCEEDED'], summary: 'B found it.' }, slow],
  });
  const [first, second, stranger, after] = out.results;
  assert.equal(first.still_running, 1);
  assert.deepEqual(first.copies.map((copy) => copy.state), ['succeeded', 'running']);
  assert.equal(first.copies[1].summary, undefined);
  assert.match(first.next, /Call fork_wait with this run_id/);
  assert.ok(out.clock >= 330, 'one call waits under Hermes\' limit for a tool call');
  assert.equal(second.still_running, undefined);
  assert.deepEqual(second.copies.map((copy) => copy.state), ['succeeded', 'succeeded']);
  assert.equal(out.posts.filter((post) => post.path === '/copies/done').length, 2, 'a finished copy is reported once');
  assert.match(stranger.message, /No copies are running under that run_id/);
  assert.match(after.message, /No copies are running under that run_id/, 'a finished run is forgotten');
});

test('a long summary is kept whole by Mia and cut for the bot, with how to read the rest', () => {
  const out = run({
    steps: [bot, { tool: 'fork_task', args: { tasks: [{ task: 'Part B' }] } }],
    backend: { '/copies/start': planned(1), '/copies/linked': linked, '/copies/done': 'number' },
    children: [{ session: 'child-b', states: ['SUCCEEDED'], summary: 'y'.repeat(20000) }],
  });
  assert.equal(out.posts[2].body.summary.length, 12000);
  const [copy] = out.results[0].copies;
  assert.equal(copy.summary.length, 6000);
  assert.match(copy.note, /copies_read and this summary_id/);
});

test('a new fork_task stops what is left of the bot\'s last one', () => {
  const out = run({
    steps: [bot, { tool: 'fork_task', args: { tasks: [{ task: 'Part B' }] } }, { tool: 'fork_task', args: { tasks: [{ task: 'Part B' }] } }],
    backend: { '/copies/start': [planned(1), { ...planned(1), runId: 'run_bbbbbbbbbbbb' }], '/copies/linked': linked, '/copies/done': 'number' },
    children: [{ session: 'child-1', states: ['RUNNING'] }, { session: 'child-2', states: ['SUCCEEDED'], summary: 'Done.' }],
  });
  assert.equal(out.results[0].still_running, 1);
  assert.deepEqual(out.cancels, [{ session: 'child-1', reason: 'A new set of copies replaced this one.' }]);
  assert.equal(out.results[1].run_id, 'run_bbbbbbbbbbbb');
});

test('only the bot writes its memory file: a copy\'s write to it is blocked', () => {
  const write = (session, file, tool = 'write_file') => ({ hook: 'pre_tool_call', kwargs: { tool_name: tool, args: { path: file }, session_id: session } });
  const out = run({
    steps: [bot, { tool: 'fork_task', args: { tasks: [{ task: 'Part B' }] } },
      write('child-b', '/home/user/mia/bots/scout/shared/memory.md'), write('child-b', 'shared/memory.md', 'patch'),
      write('child-b', 'C:\\Users\\user\\mia\\bots\\scout\\shared\\memory.md'), write('child-b', 'shared/notes.md'),
      write('live', 'shared/memory.md'), { hook: 'pre_tool_call', kwargs: { tool_name: 'read_file', args: { path: 'shared/memory.md' }, session_id: 'child-b' } }],
    backend: { '/copies/start': planned(1, true), '/copies/linked': linked, '/copies/done': 'number' },
    children: [{ session: 'child-b', states: ['SUCCEEDED'], summary: 'Done.' }],
  });
  const [, first, patch, windows, notes, theBot, reading] = out.results;
  for (const blocked of [first, patch, windows]) {
    assert.equal(blocked.action, 'block');
    assert.match(blocked.message, /Copies do not write the memory file/);
  }
  assert.deepEqual([notes, theBot, reading], [null, null, null]);
});

test('a planned writer reaches normal approvals while the other launched copy cannot change state', () => {
  const call = (session, tool, args = {}) => ({ hook: 'pre_tool_call', kwargs: { tool_name: tool, args, session_id: session } });
  const out = run({
    steps: [bot, fork,
      call('child-b', 'write_file', { path: 'draft.md' }),
      call('child-c', 'read_file', { path: 'notes.md' }),
      call('child-c', 'write_file', { path: 'notes.md' }),
      call('child-c', 'terminal', { command: 'echo changed > notes.md' }),
      call('child-c', 'mcp_google_drive_create_file', {}),
      call('child-c', 'browser_click', { ref: 'save' })],
    backend: { '/copies/start': planned(2, true), '/copies/linked': linked, '/copies/done': 'number' },
    children: [{ session: 'child-b', states: ['SUCCEEDED'], summary: 'Writer.' },
      { session: 'child-c', states: ['SUCCEEDED'], summary: 'Reader.' }],
  });
  assert.deepEqual(out.results.slice(1, 3), [null, null]);
  for (const decision of out.results.slice(3)) assert.equal(decision.action, 'block');
});

test('copies_read asks Mia for one summary or one part of the conversation, as the session that called it', () => {
  const out = run({
    steps: [bot,
      { tool: 'copies_read', args: { summary_id: 'sum_000000000001' }, kwargs: { session_id: 'live' } },
      { tool: 'copies_read', args: { conversation_part: 2 }, kwargs: { session_id: 'child-b' } },
      { tool: 'copies_read', args: {}, kwargs: { session_id: 'live' } },
      { tool: 'copies_read', args: { summary_id: 'sum_000000000002' }, kwargs: { session_id: 'live' } }],
    backend: { '/copies/read': [{ ok: true, summary_id: 'sum_000000000001', text: 'B found it.' }, { ok: true, part: 2, parts: 3, text: 'earlier' }, null] },
  });
  assert.deepEqual(out.posts.map((post) => post.body), [
    { sessionId: 'live', summaryId: 'sum_000000000001' }, { sessionId: 'child-b', conversationPart: 2 }, { sessionId: 'live', summaryId: 'sum_000000000002' }]);
  assert.deepEqual(out.results[0], { ok: true, summary_id: 'sum_000000000001', text: 'B found it.' });
  assert.equal(out.results[1].text, 'earlier');
  assert.match(out.results[2].message, /Give a summary_id or a conversation_part/);
  assert.match(out.results[3].message, /could not be read right now/);
});
