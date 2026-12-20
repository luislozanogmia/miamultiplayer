import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url),
  { createGoogleDelegationAdapter } = require("./delegation-google"),
  { createDelegationExecutor } = require("./delegation-executor"),
  { createDelegationJournal } = require("./delegation-journal"),
  { createDelegationWorker } = require("./delegation-worker");
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mia-delegation-"));
  const journal = createDelegationJournal(path.join(dir, "journal.sqlite"));
  t.after(() => {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let revision = "connection-1",
    drafts = 0,
    fail = false;
  const calls = [];
  const connector = {
    status: async () => ({
      connected: true,
      googleEmail: options.mailboxEmail || "owner@example.invalid",
      connectionRevision: revision,
    }),
    runOperation: async (op, args, limits) => {
      assert.ok(limits.timeoutMs > 0 && limits.timeoutMs <= 30000);
      calls.push(op);
      if (op === "gmail.threads.get") {
        if (options.afterRead) options.afterRead();
        return {
          id: "thread1",
          messages: [
            {
              id: "message1",
              threadId: "thread1",
              payload: {
                mimeType: "text/plain",
                body: { data: Buffer.from("Hello").toString("base64url") },
                headers: [
                  { name: "Message-ID", value: "<test@example.invalid>" },
                ],
              },
            },
          ],
        };
      }
      drafts++;
      if (fail) throw Error("provider timeout");
      return { id: "draft1", message: { id: "outgoing1" } };
    },
  };
  const adapter = createGoogleDelegationAdapter({
    ownerEmail: "owner@example.invalid",
    connectorFor: (owner) =>
      owner === "owner@example.invalid" ? connector : null,
  });
  const executor = createDelegationExecutor({
    ownerEmail: "owner@example.invalid",
    adapter,
    journal,
    now: options.now,
    runtimeGeneration: "a".repeat(48),
  });
  const context = {
    version: 1,
    teamId: "team",
    appId: "app",
    userId: "subject",
    runtimeId: "runtime",
    grantId: "grant",
    grantRevision: "1",
    connectionRevision: "connection-1",
  };
  const refs = [
    "mailbox:owner@example.invalid",
    "thread:thread1",
    "recipient:prospect@example.invalid",
  ];
  const job = {
    id: "job1",
    leaseToken: "lease1",
    context,
    authorization: {
      ownerEmail: "owner@example.invalid",
      runtimeGeneration: "a".repeat(48),
      mailboxEmail: "owner@example.invalid",
      grantRevision: "1",
      connectionRevision: "connection-1",
      resourceRefs: refs,
      capabilities: ["google.mail.create_draft", "google.mail.read_thread"],
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
    request: {
      version: 1,
      kind: "operation",
      operation: "google.mail.create_draft",
      connectionId: "connection",
      idempotencyKey: "draft-one",
      schemaVersion: 1,
      resourceRefs: refs,
      input: {
        threadId: "thread1",
        to: ["prospect@example.invalid"],
        subject: "Hello",
        body: "Follow up",
      },
      expiresInSeconds: 900,
      budget: { maxDurationSeconds: 60, maxToolCalls: 2, maxCostMicros: 0 },
    },
  };
  const check = async () => ({
    allowed: true,
    context: job.context,
    authorization: job.authorization,
  });
  return {
    job,
    adapter,
    executor,
    journal,
    check,
    calls,
    connector,
    journalPath: path.join(dir, "journal.sqlite"),
    get drafts() {
      return drafts;
    },
    set revision(v) {
      revision = v;
    },
    set fail(v) {
      fail = v;
    },
  };
}
test("bounded draft succeeds and duplicate claim with new lease returns receipt without recreating", async (t) => {
  const f = fixture(t),
    r = await f.executor.execute(f.job, f.check);
  assert.equal(r.state, "succeeded");
  assert.equal(r.result.draftId, "draft1");
  f.job.leaseToken = "newlease";
  assert.deepEqual(await f.executor.execute(f.job, f.check), r);
  assert.equal(f.drafts, 1);
});
test("different owner, revoked grant, changed connection and send/agent are denied", async (t) => {
  const f = fixture(t);
  f.job.authorization.ownerEmail = "other@example.invalid";
  assert.equal((await f.executor.execute(f.job, f.check)).state, "failed");
  f.job.authorization.ownerEmail = "owner@example.invalid";
  assert.equal(
    (await f.executor.execute(f.job, async () => ({ allowed: false })))
      .errorCode,
    "grant_stale",
  );
  f.revision = "new";
  assert.equal(
    (await f.executor.execute(f.job, f.check)).errorCode,
    "connection_changed",
  );
  f.revision = "connection-1";
  f.job.request.operation = "google.mail.send";
  assert.equal(
    (await f.executor.execute(f.job, f.check)).errorCode,
    "unsupported_capability",
  );
  f.job.request.kind = "agent";
  assert.equal(
    (await f.executor.execute(f.job, f.check)).errorCode,
    "invalid_request",
  );
  assert.equal(f.calls.length, 0);
});
test("input identity, unapproved recipient/thread and reply address cannot widen grant", async (t) => {
  for (const patch of [
    { owner: "other" },
    { to: ["other@example.invalid"] },
    { threadId: "unapproved" },
    { replyTo: "other@example.invalid" },
  ]) {
    const f = fixture(t);
    Object.assign(f.job.request.input, patch);
    assert.equal((await f.executor.execute(f.job, f.check)).state, "failed");
    assert.equal(f.drafts, 0);
  }
});
test("uncertain draft remains reconciliation-required across journal reopen; no blind retry", async (t) => {
  const f = fixture(t);
  f.fail = true;
  assert.equal(
    (await f.executor.execute(f.job, f.check)).state,
    "reconciliation_required",
  );
  assert.equal(
    (await f.executor.execute(f.job, f.check)).state,
    "reconciliation_required",
  );
  assert.equal(f.drafts, 1);
});
test("revoke after thread read prevents draft creation", async (t) => {
  const f = fixture(t);
  let n = 0;
  const check = async () => {
    n++;
    return n < 4 ? f.check() : { allowed: false };
  };
  assert.equal(
    (await f.executor.execute(f.job, check)).state,
    "reconciliation_required",
  );
  assert.equal(f.drafts, 0);
});
test("read returns bounded safe message fields and provider debug content never crosses", async (t) => {
  const f = fixture(t);
  f.job.request.operation = "google.mail.read_thread";
  f.job.request.input = { threadId: "thread1" };
  const r = await f.executor.execute(f.job, f.check);
  assert.equal(r.state, "succeeded");
  assert.equal(r.result.messages[0].body, "Hello");
  assert.deepEqual(Object.keys(r.result), ["threadId", "messages"]);
  assert.equal(f.drafts, 0);
});
test("worker advertises, claims, rechecks and completes without overlapping ticks", async () => {
  let finish;
  const pending = new Promise((r) => (finish = r)),
    calls = [];
  const worker = createDelegationWorker({
    transport: async (route) => {
      calls.push(route);
      if (route === "claim") {
        await pending;
        return { job: null };
      }
      return {};
    },
    executor: {
      catalog: async () => ({
        ownerEmail: "owner@example.invalid",
        connectionRevision: "1",
        capabilities: [],
      }),
    },
  });
  const p = worker.tick();
  await Promise.resolve();
  await worker.tick();
  finish();
  await p;
  assert.deepEqual(calls, ["advertise", "claim"]);
  worker.stop();
  await worker.tick();
  assert.equal(calls.length, 2);
});
test("Google allowlist accepts bounded thread/draft names but rejects raw/deletion operations", () => {
  const { assertAllowedGwsOperation } = require("./google-account-connector");
  assert.doesNotThrow(() =>
    assertAllowedGwsOperation("gmail.threads.get", [
      "--params",
      '{"userId":"me","id":"thread1"}',
    ]),
  );
  assert.doesNotThrow(() =>
    assertAllowedGwsOperation("gmail.drafts.create", [
      "--params",
      '{"userId":"me"}',
      "--json",
      "{}",
    ]),
  );
  assert.throws(() => assertAllowedGwsOperation("gmail.messages.delete", []));
});

test("distinct member and verified Google mailbox are supported without widening owner", async (t) => {
  const f = fixture(t, { mailboxEmail: "mailbox@example.invalid" });
  f.job.authorization.mailboxEmail = "mailbox@example.invalid";
  f.job.authorization.resourceRefs[0] = "mailbox:mailbox@example.invalid";
  assert.equal(
    (await f.adapter.catalog()).mailboxEmail,
    "mailbox@example.invalid",
  );
  assert.equal((await f.executor.execute(f.job, f.check)).state, "succeeded");
});
test("account revision switch during thread read prevents the draft", async (t) => {
  let f;
  f = fixture(t, {
    afterRead: () => {
      f.revision = "changed";
    },
  });
  assert.equal(
    (await f.executor.execute(f.job, f.check)).state,
    "reconciliation_required",
  );
  assert.equal(f.drafts, 0);
});
test("account switch after prepare prevents even the thread read", async (t) => {
  const f = fixture(t);
  let count = 0;
  const check = async () => {
    if (++count === 3) f.revision = "changed";
    return f.check();
  };
  await f.executor.execute(f.job, check);
  assert.equal(f.calls.length, 0);
});
test("elapsed operation budget prevents a subsequent effect", async (t) => {
  let now = Date.now();
  const f = fixture(t, {
    now: () => now,
    afterRead: () => {
      now += 61000;
    },
  });
  assert.equal(
    (await f.executor.execute(f.job, f.check)).state,
    "reconciliation_required",
  );
  assert.equal(f.drafts, 0);
});
test("journal is private and uncertain intent survives reopening", async (t) => {
  const f = fixture(t);
  f.fail = true;
  await f.executor.execute(f.job, f.check);
  assert.equal(fs.statSync(f.journalPath).mode & 0o777, 0o600);
  const second = createDelegationJournal(f.journalPath);
  t.after(() => second.close());
  assert.equal(second.read(f.job.id).state, "intent");
  assert.equal(second.read(f.job.id).binding.includes("Follow up"), false);
});
test("invalid verified mailbox and replyTo types are denied", async (t) => {
  const f = fixture(t, {
    mailboxEmail: "owner@example.invalid\r\nBcc: other@example.invalid",
  });
  assert.equal(
    (await f.adapter.catalog()).capabilities[0].availability,
    "disconnected",
  );
  const g = fixture(t);
  g.job.request.input.replyTo = {};
  assert.equal((await g.executor.execute(g.job, g.check)).state, "failed");
  assert.equal(g.calls.length, 0);
});
test("private captured member credential preserves existing Board activity", () => {
  const { teamLog } = require("./team-activity");
  const log = teamLog({
    MIA_BOARD_SOCKET: "/example/board.sock",
    MIA_MEMBER_CREDENTIAL: "test-member",
  });
  assert.equal(log.headers.Authorization, "Bearer test-member");
  const source = fs.readFileSync(
    new URL("./server.js", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /log: teamActivityModule\.teamLog\(\{\.\.\.process\.env, MIA_MEMBER_CREDENTIAL: delegationConfig\.credential\}\)/,
  );
});

test("time consumed by awaited broker check cannot start a provider call", async (t) => {
  let now = Date.now();
  const f = fixture(t, { now: () => now });
  let checks = 0;
  const check = async () => {
    if (++checks === 3) now += 61000;
    return f.check();
  };
  await f.executor.execute(f.job, check);
  assert.equal(f.calls.length, 0);
});
test("connector accepts only a smaller trusted provider timeout", async () => {
  const {
    createGoogleAccountConnector,
  } = require("./google-account-connector");
  const limits = [];
  const connector = createGoogleAccountConnector({
    runtime: { available: true, gwsBin: "/fixture/gws" },
    runProcess: async (_file, _args, options) => {
      limits.push(options.timeout);
      return { code: 0, stdout: '{"id":"thread1"}' };
    },
  });
  await connector.runOperation(
    "gmail.threads.get",
    ["--params", '{"userId":"me","id":"thread1"}'],
    { timeoutMs: 321 },
  );
  assert.equal(limits.length, 1);
  assert.ok(limits[0] > 0 && limits[0] <= 321);
  await assert.rejects(
    connector.runOperation("gmail.threads.get", [], { timeoutMs: 30001 }),
  );
});

test("new runtime generation rejects jobs pinned to another process", async (t) => {
  const f = fixture(t);
  f.job.authorization.runtimeGeneration = "b".repeat(48);
  assert.equal((await f.executor.execute(f.job, f.check)).state, "failed");
  assert.equal(f.calls.length, 0);
});
test("cached successful result still requires a current grant", async (t) => {
  const f = fixture(t);
  assert.equal((await f.executor.execute(f.job, f.check)).state, "succeeded");
  assert.equal(
    (await f.executor.execute(f.job, async () => ({ allowed: false })))
      .errorCode,
    "grant_stale",
  );
  assert.equal(f.drafts, 1);
});

test("owner-bound status verification cannot consume the deadline then start a draft", async () => {
  const {
    createGoogleAccountConnector,
    GWS_OAUTH_SCOPES,
  } = require("./google-account-connector");
  const calls = [];
  const binding = {
    owner: "member",
    revision: "account-1",
    googleEmail: "mailbox@example.invalid",
  };
  const connector = createGoogleAccountConnector({
    runtime: { available: true, gwsBin: "/fixture/gws" },
    binding: {
      currentOwner: () => "member",
      read: () => binding,
      write: () => {},
    },
    runProcess: async (_file, args) => {
      calls.push(args.slice(0, 4).join(" "));
      if (args[0] === "auth") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          code: 0,
          stdout: JSON.stringify({
            token_valid: true,
            scopes: GWS_OAUTH_SCOPES,
          }),
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ emailAddress: "mailbox@example.invalid" }),
      };
    },
  });
  await assert.rejects(
    connector.runOperation(
      "gmail.drafts.create",
      ["--params", '{"userId":"me"}', "--json", "{}"],
      { timeoutMs: 1 },
    ),
    /deadline_exceeded/,
  );
  assert.equal(
    calls.some((value) => value.includes("drafts")),
    false,
  );
  assert.equal(calls.length, 2);
});
