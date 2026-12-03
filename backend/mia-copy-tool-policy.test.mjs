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
