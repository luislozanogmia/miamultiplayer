import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import test from 'node:test';

const pluginDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'hermes-plugins', 'mia-copies');

test('copy tool hook enforces the writer bit before local or connected-app mutation', async () => {
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("copies", sys.argv[1] + "/__init__.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m._copy_sessions.update({"reader": {"writer": False, "linked": True},
                         "writer": {"writer": True, "linked": True},
                         "unlinked": {"writer": True, "linked": False}})
calls = [("reader", "read_file", {"path": "notes.txt"}),
         ("reader", "write_file", {"path": "notes.txt"}),
         ("reader", "process", {"command": "build"}),
         ("reader", "terminal", {"command": "echo x > notes.txt"}),
         ("reader", "mcp_google_drive_create_file", {}),
         ("reader", "browser_click", {}),
         ("reader", "new_hermes_tool", {}),
         ("writer", "write_file", {"path": "notes.txt"}),
         ("writer", "write_file", {"path": "shared/memory.md"}),
         ("unlinked", "read_file", {}),
         ("parent", "write_file", {"path": "notes.txt"})]
print(json.dumps([m._on_pre_tool_call(tool_name=tool, args=args, session_id=session)
                  for session, tool, args in calls]))
`;
  const { stdout } = await promisify(execFile)('python3', ['-c', script, pluginDir]);
  const decisions = JSON.parse(stdout);
  assert.equal(decisions[0], null);
  for (const decision of decisions.slice(1, 7)) assert.equal(decision.action, 'block');
  assert.equal(decisions[7], null, 'writer still reaches normal ask-before-do');
  assert.equal(decisions[8].action, 'block', 'no copy writes shared memory');
  assert.equal(decisions[9].action, 'block', 'unlinked copies fail closed');
  assert.equal(decisions[10], null, 'the parent bot is unchanged');
});

test('reader shell and code execution remain blocked with actionable handback; parent and writer are unchanged', async () => {
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("copies", sys.argv[1] + "/__init__.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m._copy_sessions.update({"reader": {"writer": False, "linked": True},
                         "writer": {"writer": True, "linked": True}})
calls = [("terminal", {"command": "git diff --stat"}),
         ("terminal", {"command": "node --test bot-copy-turns.test.mjs"}),
         ("execute_code", {"code": "print(1)"})]
allowed = ["read_file", "search_files", "web_search", "web_extract", "vision_analyze"]
print(json.dumps({
    "blocked": [m._on_pre_tool_call(tool_name=t, args=a, session_id="reader") for t, a in calls],
    "reads": [m._on_pre_tool_call(tool_name=t, args={}, session_id="reader") for t in allowed],
    "parent": [m._on_pre_tool_call(tool_name=t, args=a, session_id="parent") for t, a in calls],
    "writer": [m._on_pre_tool_call(tool_name=t, args=a, session_id="writer") for t, a in calls],
    "description": m.FORK_SCHEMA["description"]
}))
`;
  const { stdout } = await promisify(execFile)('python3', ['-c', script, pluginDir]);
  const result = JSON.parse(stdout);
  for (const decision of result.blocked) {
    assert.equal(decision.action, 'block');
    assert.match(decision.message, /even for read-only commands/);
    assert.match(decision.message, /read_file\/search_files/);
    assert.match(decision.message, /parent must run them and finish the job/);
    assert.match(decision.message, /Inherited execution instructions do not override/);
    assert.match(decision.message, /Do not retry via another tool or request approval/);
  }
  assert.deepEqual(result.reads, Array(5).fill(null));
  assert.deepEqual(result.parent, Array(3).fill(null), 'no new parent restriction');
  assert.deepEqual(result.writer, Array(3).fill(null), 'writer still reaches existing approvals');
  assert.match(result.description, /cannot use terminal, shell, Git, tests or execute_code/);
  assert.match(result.description, /parent; run those commands and finish verification yourself/);
});
