'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const dispatch = require('../../../backend/member-dispatch');
const sdk = file => import(pathToFileURL(path.join(process.argv[2], file)).href);

test('only the intended member wakes and claims the task once', { timeout: 8000 }, async t => {
  const { openMemberTasks, memberTaskReply } = await sdk('cli/src/member-tasks.mjs');
  const { startMemberLinks } = await sdk('machine/src/member-apps.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-'));
  const queue = openMemberTasks({ file: ':memory:' });
  const links = startMemberLinks(root, () => {});
  const app = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer fixture') return res.writeHead(403).end();
    let data = '';
    for await (const chunk of req) data += chunk;
    res.end(JSON.stringify(await memberTaskReply(queue, req.headers['x-mia-person'], JSON.parse(data))));
  });
  let dispatcher;
  t.after(() => {
    dispatcher?.close();
    queue.close();
    links.close();
    app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const members = {}, workers = [];
  for (const id of ['one', 'two']) {
    const dir = links.folder(id, 1);
    members[id] = { uid: 1, person: id + '@example.test',
      apps: { notes: { port: app.address().port, mcp: '/mcp', token: 'fixture' } } };
    workers.push({ bot: { id }, automation: { id: 'approved' }, server: 't_notes', socket: path.join(dir, 'notes.sock') });
  }
  await links.set(members);
  const observed = [];
  const completed = Promise.withResolvers();
  dispatcher = dispatch.dispatcher({
    current: () => workers,
    run(bot, id, options) {
      observed.push([bot.id, id, options]);
      completed.resolve();
    },
  });
  const id = queue.enqueue({ person: members.two.person, key: 'review', dueAt: Date.now(),
    payload: { command: 'ignored', bot: 'one' } });
  dispatcher.tick();
  dispatcher.tick();
  await completed.promise;
  assert.deepEqual(observed, [['two', 'approved', { wakeServer: 't_notes' }]]);
  assert.equal((await queue.call(members.one.person, 'claim_task')).task, null);
  const { task } = await queue.call(members.two.person, 'claim_task');
  assert.equal(task.id, id);
  assert.equal((await queue.call(members.two.person, 'claim_task')).task, null);
  const receipt = { id, lease: task.lease, outcome: 'done', result: { count: 1 } };
  assert.equal((await queue.call(members.one.person, 'finish_task', receipt)).accepted, false);
  assert.equal((await queue.call(members.two.person, 'finish_task', receipt)).accepted, true);
  assert.deepEqual(queue.status(id), { state: 'done', result: { count: 1 } });
});
