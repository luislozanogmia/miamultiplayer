'use strict';
// Run through the sdk-delegation-roundtrip Lab suite.
// All accounts, consent responses and Gmail calls are synthetic. The SDK broker,
// local socket protocol, executor, Google adapter and SQLite journal are real.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const [sdk, mia] = process.argv.slice(2);
if (!sdk || !mia) throw Error('Pass the SDK repository and Mia repository paths.');
const useSdk = (file) => import(pathToFileURL(path.resolve(sdk, 'delegation/runtime', file)).href);
const useMia = (file) => require(path.resolve(mia, 'backend', file));

test('real delegation broker and Mia worker agree on consent, owner isolation, reads, draft receipts and reconciliation', async (t) => {
  const { DelegationBroker } = await useSdk('broker.mjs');
  const { startWorkerServer } = await useSdk('http.mjs');
  const { createDelegationWorker, createSocketTransport } = useMia('delegation-worker.js');
  const { createDelegationExecutor } = useMia('delegation-executor.js');
  const { createDelegationJournal } = useMia('delegation-journal.js');
  const { createGoogleDelegationAdapter } = useMia('delegation-google.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-roundtrip-'));
  const ownerEmail = 'member@example.invalid',
    mailbox = 'mailbox@example.invalid';
  const otherEmail = 'other@example.invalid',
    recipient = 'recipient@example.invalid';
  const broker = new DelegationBroker({
    file: path.join(directory, 'machine', 'state.json'),
    teamId: 'fixture-team',
    origin: 'https://team.example.invalid',
    members: [ownerEmail, otherEmail],
    runtimes: { [ownerEmail]: 'fixture-runtime', [otherEmail]: 'other-runtime' },
    apps: ['fixture-app', 'other-app'],
  });
  const identity = (email, subject) =>
    broker.identify({ email, subject, issuer: 'https://auth.example.invalid' });
  const member = identity(ownerEmail, 'member-id'),
    other = identity(otherEmail, 'other-id');
  const socketPath = path.join(directory, 'socket', 'broker.sock');
  const credential = randomBytes(32).toString('hex');
  const server = await startWorkerServer({
    broker,
    socketPath,
    authenticate: (header) =>
      header === 'Bearer ' + credential ? { email: ownerEmail, generation: 'member-generation' } : null,
  });
  const journalPath = path.join(directory, 'worker', 'journal.sqlite');
  const journal = createDelegationJournal(journalPath);
  t.after(async () => {
    await server.close();
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const calls = [],
    warnings = [];
  let drafts = 0;
  const { createGoogleAccountConnector, GWS_OAUTH_SCOPES } = useMia('google-account-connector.js');
  let dispatchDelegatedDraft;
  const binding = { owner: ownerEmail, googleEmail: mailbox, revision: 'google-revision' };
  const ok = (value) => ({ code: 0, stdout: JSON.stringify(value) });
  const connector = createGoogleAccountConnector({
    runtime: { available: true, gwsBin: '/fixture/gws' },
    bindDelegatedDraft: (fn) => {
      dispatchDelegatedDraft = fn;
    },
    binding: {
      currentOwner: () => ownerEmail,
      read: () => binding,
      write: () => assert.fail('unexpected account update'),
    },
    runProcess: async (_file, argv) => {
      if (argv[0] === 'auth') return ok({ token_valid: true, scopes: GWS_OAUTH_SCOPES });
      if (argv[2] === 'getProfile') return ok({ emailAddress: mailbox });
      assert.deepEqual(argv.slice(0, 2), ['gmail', 'users']);
      const op = ['gmail', ...argv.slice(2, 4)].join('.');
      const args = argv.slice(4);
      const params = JSON.parse(args[1]);
      calls.push([op, params.format]);
      if (op === 'gmail.threads.get') {
        const payload = { headers: [{ name: 'Message-ID', value: '<synthetic@example.invalid>' }] };
        if (params.format === 'full')
          Object.assign(payload, {
            mimeType: 'text/plain',
            body: { data: Buffer.from('synthetic read body').toString('base64url') },
          });
        else assert.deepEqual(params.metadataHeaders, ['Message-ID']);
        return ok({ id: 'thread1', messages: [{ threadId: 'thread1', id: 'message1', payload }] });
      }
      assert.equal(op, 'gmail.drafts.create');
      const message = JSON.parse(args[3]).message;
      assert.equal(message.threadId, 'thread1');
      assert.match(
        Buffer.from(message.raw, 'base64url').toString(),
        /In-Reply-To: <synthetic@example.invalid>/,
      );
      drafts++;
      return ok({ id: 'draft' + drafts, message: { id: 'created' + drafts } });
    },
  });
  const adapter = createGoogleDelegationAdapter({
    ownerEmail,
    connectorFor: (owner) => (owner === ownerEmail ? connector : null),
  });
  const executor = createDelegationExecutor({
    ownerEmail,
    adapter,
    journal,
    dispatchDelegatedDraft,
  });
  const transport = createSocketTransport({ socketPath, credential });
  const worker = createDelegationWorker({ transport, executor, warn: (message) => warnings.push(message) });
  t.after(() => worker.stop());
  const tick = async () => {
    await worker.tick();
    assert.deepEqual(warnings, []);
  };
  await assert.rejects(
    createSocketTransport({ socketPath, credential: randomBytes(32).toString('hex') })('claim', {}),
  );
  await tick();
  const app = 'fixture-app',
    refs = ['mailbox:' + mailbox, 'thread:thread1', 'recipient:' + recipient];
  const capabilities = broker.catalog(member, app).capabilities.map((v) => v.id);
  assert.deepEqual(capabilities, ['google.mail.read_thread', 'google.mail.create_draft']);
  const connection = broker.createConnection(member, app, {
    version: 1,
    capabilities,
    resourceRefs: refs,
    mode: 'interactive',
    expiresInSeconds: 1200,
  }).connection.id;
  const decide = (id, answer) => {
    const review = broker.review(member, id);
    return broker.decide(member, id, review.csrf, answer);
  };
  decide(connection, 'approve');
  const request = (idempotencyKey, write) => ({
    version: 1,
    connectionId: connection,
    idempotencyKey,
    kind: 'operation',
    operation: capabilities[write ? 1 : 0],
    schemaVersion: 1,
    resourceRefs: write ? refs : refs.slice(0, 2),
    expiresInSeconds: 120,
    input: write
      ? { body: 'synthetic draft text', threadId: 'thread1', subject: 'Synthetic résumé', to: [recipient] }
      : { threadId: 'thread1' },
    budget: { maxToolCalls: write ? 2 : 1, maxCostMicros: 0, maxDurationSeconds: 60 },
  });
  const submit = (payload) => broker.createJob(member, app, payload).job.jobId;
  const get = (id) => broker.getJob(member, app, id).job;
  const read = submit(request('read', false));
  await tick();
  assert.equal(get(read).state, 'succeeded');
  assert.equal(get(read).result.messages[0].body, 'synthetic read body');
  assert.equal(journal.read(read).result, null);
  assert.throws(() => broker.getJob(other, app, read));
  assert.throws(() => broker.getJob(member, 'other-app', read));
  const payload = request('draft', true);
  const draft = submit(payload);
  assert.equal(get(draft).state, 'awaiting_approval');
  await tick();
  assert.deepEqual(calls, [['gmail.threads.get', 'full']]);
  decide(draft, 'approve');
  await tick();
  assert.equal(get(draft).state, 'succeeded');
  assert.deepEqual(get(draft).receiptRefs, ['draft:draft1']);
  assert.deepEqual(get(draft).result, { threadId: 'thread1', draftId: 'draft1', messageId: 'created1' });
  assert.equal(submit(payload), draft);
  await tick();
  assert.equal(drafts, 1);
  assert.deepEqual(calls, [
    ['gmail.threads.get', 'full'],
    ['gmail.threads.get', 'metadata'],
    ['gmail.drafts.create', undefined],
  ]);
  const uncertain = submit(request('receipt-loss', true));
  decide(uncertain, 'approve');
  journal.complete = () => {
    throw Error('simulated local journal failure');
  };
  await tick();
  assert.equal(get(uncertain).state, 'reconciliation_required');
  assert.equal(journal.read(uncertain).state, 'intent');
  await tick();
  assert.equal(drafts, 2);
  decide(connection, 'revoke');
  assert.throws(() => get(read));
  assert.throws(() => get(draft));
  const journalBytes = fs.readFileSync(journalPath);
  for (const text of [
    'synthetic read body',
    'synthetic draft text',
    mailbox,
    recipient,
    'synthetic@example.invalid',
  ]) {
    assert.ok(!journalBytes.includes(text));
  }
});
