import test from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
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
function digest(value) {
  const json = JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash("sha256").update(json).digest("hex");
}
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
  const calls = [],
    parameters = [];
  const connector = {
    status: async () => ({
      connected: true,
      googleEmail: options.mailboxEmail || "owner@example.invalid",
      connectionRevision: revision,
    }),
    runOperation: async (op, args, limits) => {
      assert.ok(limits.timeoutMs > 0 && limits.timeoutMs <= 30000);
      calls.push(op);
      parameters.push(JSON.parse(args[1]));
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
    dispatchDelegatedDraft: (message, limits) =>
      connector.runOperation(
        "gmail.drafts.create",
        ["--params", '{"userId":"me"}', "--json", JSON.stringify({ message })],
        limits,
      ),
    now: options.now,
    provider: options.provider,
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
      connectionId: "grant",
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
    requestDigest: digest(job.request),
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
    parameters,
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
test("Google allowlist accepts thread reads, excludes drafts but rejects raw/deletion operations", () => {
  const { assertAllowedGwsOperation } = require("./google-account-connector");
  assert.doesNotThrow(() =>
    assertAllowedGwsOperation("gmail.threads.get", [
      "--params",
      '{"userId":"me","id":"thread1"}',
    ]),
  );
  assert.throws(() =>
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
  let dispatchDraft;
  const connector = createGoogleAccountConnector({
    bindDelegatedDraft: (fn) => {
      dispatchDraft = fn;
    },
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
    connector.runOperation("GMAIL.DRAFTS.CREATE", [], {
      beforeProvider: async () => {},
      expectedConnectionRevision: binding.revision,
      expectedMailboxEmail: binding.googleEmail,
    }),
    /google_operation_forbidden/,
  );
  assert.deepEqual(calls, []);
  await assert.rejects(
    dispatchDraft(
      { threadId: "thread1", raw: "YWJj" },
      {
        timeoutMs: 1,
        beforeProvider: async () => {},
        expectedConnectionRevision: binding.revision,
        expectedMailboxEmail: binding.googleEmail,
      },
    ),
    /deadline_exceeded/,
  );
  assert.equal(
    calls.some((value) => value.includes("drafts")),
    false,
  );
  assert.equal(calls.length, 2);
});

test("every broker boundary requires the exact approved request digest", async (t) => {
  for (const at of [1, 2, 3, 4, 5, 6]) {
    const f = fixture(t);
    let checks = 0;
    const response = await f.executor.execute(f.job, async () => {
      const check = await f.check();
      if (++checks === at)
        check.requestDigest = digest({
          ...f.job.request,
          input: { ...f.job.request.input, body: "changed draft" },
        });
      return check;
    });
    assert.equal(checks, at);
    assert.notEqual(response.state, "succeeded");
    assert.equal(f.drafts, 0);
  }
});

test("missing digest, wrong connection and changed identities are rejected before provider access", async (t) => {
  for (const change of [
    (row) => delete row.requestDigest,
    (row) => {
      row.allowed = "true";
    },
    (row) => {
      row.context.extra = "unexpected";
    },
    ...["teamId", "appId", "userId", "grantId", "runtimeId"].map(
      (key) => (row) => {
        row.context[key] = "other";
      },
    ),
    (row) => {
      row.authorization.mailboxEmail = "other@example.invalid";
    },
  ]) {
    const f = fixture(t),
      row = structuredClone(await f.check());
    change(row);
    const out = await f.executor.execute(f.job, async () => row);
    assert.equal(out.errorCode, "grant_stale");
    assert.equal(f.calls.length, 0);
  }
  const f = fixture(t);
  f.job.request.connectionId = "other";
  assert.equal(
    (await f.executor.execute(f.job, f.check)).errorCode,
    "forbidden",
  );
  assert.equal(f.calls.length, 0);
});

test("request digest ignores key order but binds subject, recipients and array order", async (t) => {
  const f = fixture(t),
    approved = await f.check();
  for (const patch of [
    { input: { ...f.job.request.input, subject: "changed" } },
    { input: { ...f.job.request.input, to: ["other@example.invalid"] } },
    { resourceRefs: [...f.job.request.resourceRefs].reverse() },
  ]) {
    const out = await f.executor.execute(
      { ...f.job, request: { ...f.job.request, ...patch } },
      async () => approved,
    );
    assert.equal(out.errorCode, "grant_stale");
  }
  assert.equal(f.calls.length, 0);
  const reverse = (obj) => Object.fromEntries(Object.entries(obj).reverse());
  f.job.request = reverse(f.job.request);
  f.job.request.input = reverse(f.job.request.input);
  const out = await f.executor.execute(f.job, async () => ({
    ...approved,
    context: reverse(approved.context),
    authorization: reverse(approved.authorization),
  }));
  assert.equal(out.state, "succeeded");
  assert.deepEqual(f.parameters[0], {
    userId: "me",
    id: "thread1",
    format: "metadata",
    metadataHeaders: ["Message-ID"],
    fields: "id,messages(payload(headers(name,value)))",
  });
});

test("a lost success receipt after a draft leaves durable intent and cannot run twice", async (t) => {
  const f = fixture(t);
  f.journal.complete = () => {
    throw Error("disk unavailable");
  };
  const result = await f.executor.execute(f.job, f.check);
  assert.deepEqual(result, {
    state: "reconciliation_required",
    errorCode: "reconciliation_required",
    receiptRefs: [],
  });
  const other = createDelegationJournal(f.journalPath);
  t.after(() => other.close());
  assert.equal(other.read(f.job.id).state, "intent");
  assert.deepEqual(await f.executor.execute(f.job, f.check), result);
  assert.equal(f.drafts, 1);
});

test("the journal retains no message content and a repeated read cannot disclose or refetch it", async (t) => {
  const f = fixture(t);
  f.job.request.operation = "google.mail.read_thread";
  f.job.request.input = { threadId: "thread1" };
  const result = await f.executor.execute(f.job, f.check);
  assert.equal(result.result.messages[0].body, "Hello");
  assert.equal(f.parameters[0].format, "full");
  assert.equal(f.journal.read(f.job.id).result, null);
  const bytes = fs.readFileSync(f.journalPath);
  for (const value of ["Hello", "test@example.invalid", "thread1", "message1"])
    assert.ok(!bytes.includes(value));
  assert.equal(
    (await f.executor.execute(f.job, f.check)).errorCode,
    "idempotency_conflict",
  );
  assert.equal(f.calls.length, 1);
});

test("legacy journals discard message contents while preserving draft receipts and pending intents", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mia-journal-"));
  const file = path.join(dir, "old.sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec(
    "CREATE TABLE delegation_effects(job_id TEXT PRIMARY KEY, binding TEXT NOT NULL,state TEXT NOT NULL,result TEXT)",
  );
  const insert = legacy.prepare(
    "INSERT INTO delegation_effects VALUES(?,?,?,?)",
  );
  insert.run(
    "read",
    "hash",
    "complete",
    JSON.stringify({
      state: "succeeded",
      result: {
        messages: [
          {
            body: "legacy-private-body",
            headers: [{ value: "legacy-header" }],
          },
        ],
      },
    }),
  );
  insert.run(
    "draft",
    "hash",
    "complete",
    JSON.stringify({
      state: "succeeded",
      result: {
        draftId: "draft42",
        messageId: "id42",
        threadId: "legacy-thread",
        body: "legacy-draft",
      },
    }),
  );
  insert.run("pending", "hash", "intent", null);
  legacy.close();
  const journal = createDelegationJournal(file);
  t.after(() => {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(journal.read("read").result, null);
  assert.deepEqual(journal.read("draft").result, {
    draftId: "draft42",
    messageId: "id42",
  });
  assert.equal(journal.read("pending").state, "intent");
  assert.ok(!fs.readFileSync(file).includes("legacy-"));
});

test("transport diagnostics are rate limited and never contain exception or job data", async () => {
  const warnings = [];
  let now = 0;
  const worker = createDelegationWorker({
    now: () => now,
    warn: (...args) => warnings.push(args),
    executor: { catalog: async () => ({}) },
    transport: async (route) => {
      if (route === "claim") throw Error("private diagnostic");
    },
  });
  for (let i = 0; i < 50; i++) await worker.tick();
  assert.equal(warnings.length, 1);
  now += 60000;
  await worker.tick();
  assert.equal(warnings.length, 2);
  assert.match(JSON.stringify(warnings), /claim/);
  assert.doesNotMatch(JSON.stringify(warnings), /private diagnostic/);
});

test("a connector profile switch during authentication or final broker check blocks provider dispatch", async () => {
  const {
    createGoogleAccountConnector,
    GWS_OAUTH_SCOPES,
  } = require("./google-account-connector");
  for (const stage of ["profile", "check"]) {
    const pinned = {
      owner: "member",
      revision: "initial",
      googleEmail: "owner@example.invalid",
    };
    let binding = { ...pinned };
    const calls = [];
    let dispatchDraft;
    const connector = createGoogleAccountConnector({
      bindDelegatedDraft: (fn) => {
        dispatchDraft = fn;
      },
      runtime: { available: true, gwsBin: "/fixture/gws" },
      binding: {
        currentOwner: () => "member",
        read: () => binding,
        write: (v) => {
          binding = v;
        },
      },
      runProcess: async (_file, args) => {
        calls.push(args.slice(0, 3).join(" "));
        const payload =
          args[0] === "auth"
            ? { token_valid: true, scopes: GWS_OAUTH_SCOPES }
            : {
                emailAddress:
                  stage === "profile"
                    ? "other@example.invalid"
                    : pinned.googleEmail,
              };
        return { code: 0, stdout: JSON.stringify(payload) };
      },
    });
    await assert.rejects(
      dispatchDraft(
        { threadId: "thread1", raw: "YWJj" },
        {
          timeoutMs: 30000,
          expectedConnectionRevision: pinned.revision,
          expectedMailboxEmail: pinned.googleEmail,
          beforeProvider: async () => {
            binding = { ...binding, revision: "changed" };
          },
        },
      ),
      /google_connection_changed/,
    );
    assert.deepEqual(calls, ["auth status", "gmail users getProfile"]);
  }
});

test("a stale final check cannot release thread contents or report a draft as absent", async (t) => {
  for (const read of [true, false]) {
    const f = fixture(t);
    if (read) {
      f.job.request.operation = "google.mail.read_thread";
      f.job.request.input = { threadId: "thread1" };
    }
    const result = await f.executor.execute(f.job, async () => {
      const check = await f.check();
      if (read ? f.calls.length : f.drafts)
        check.requestDigest = "0".repeat(64);
      return check;
    });
    assert.equal(result.state, read ? "failed" : "reconciliation_required");
    assert.ok(!("result" in result));
    assert.equal(f.drafts, read ? 0 : 1);
  }
});

test("replay with an unreadable draft receipt preserves the record and requires reconciliation", async (t) => {
  const f = fixture(t);
  assert.equal((await f.executor.execute(f.job, f.check)).state, "succeeded");
  const db = new DatabaseSync(f.journalPath);
  t.after(() => db.close());
  db.prepare("UPDATE delegation_effects SET result=? WHERE job_id=?").run(
    "{",
    f.job.id,
  );
  f.job.leaseToken = "newlease";
  assert.deepEqual(await f.executor.execute(f.job, f.check), {
    state: "reconciliation_required",
    errorCode: "reconciliation_required",
    receiptRefs: [],
  });
  assert.equal(f.drafts, 1);
  assert.equal(
    db
      .prepare("SELECT result FROM delegation_effects WHERE job_id=?")
      .get(f.job.id).result,
    "{",
  );
});

test("the approved draft dispatch is single use even inside the adapter", async (t) => {
  const f = fixture(t);
  const prepare = f.adapter.prepare;
  let captured;
  f.adapter.prepare = async (...args) => {
    const action = await prepare(...args);
    return {
      ...action,
      async run(guard, draft) {
        captured = draft;
        const result = await action.run(guard, draft);
        await assert.rejects(draft("YWJj"));
        return result;
      },
    };
  };
  assert.equal((await f.executor.execute(f.job, f.check)).state, "succeeded");
  await assert.rejects(captured("YWJj"));
  assert.equal(f.drafts, 1);
});

test("brokered draft transport loss cannot switch to a local Google process", async () => {
  const {
    createGoogleAccountConnector,
    GWS_OAUTH_SCOPES,
  } = require("./google-account-connector");
  const account = {
    owner: "member",
    revision: "r1",
    googleEmail: "account@example.invalid",
  };
  const env = {
    MIA_GOOGLE_BROKER_URL: "http://127.0.0.1:12345",
    MIA_GOOGLE_BROKER_RUN_TOKEN: "x".repeat(43),
  };
  let local = 0,
    draftAttempts = 0,
    draft;
  const settings = {
    env,
    runtime: { available: true, gwsBin: "/fixture/gws" },
    bindDelegatedDraft: (fn) => {
      draft = fn;
    },
    binding: {
      currentOwner: () => account.owner,
      read: () => account,
      write: () => assert.fail(),
    },
    runProcess: async () => {
      local++;
      throw Error("unexpected local call");
    },
    fetchImpl: async (_url, options) => {
      const { args } = JSON.parse(options.body);
      if (args[2] === "drafts") {
        draftAttempts++;
        throw Error("lost reply");
      }
      const payload =
        args[0] === "auth"
          ? { token_valid: true, scopes: GWS_OAUTH_SCOPES }
          : { emailAddress: account.googleEmail };
      return {
        ok: true,
        json: async () => ({ code: 0, stdout: JSON.stringify(payload) }),
      };
    },
  };
  createGoogleAccountConnector(settings);
  const limits = {
    expectedConnectionRevision: account.revision,
    expectedMailboxEmail: account.googleEmail,
    beforeProvider: async () => {
      delete env.MIA_GOOGLE_BROKER_RUN_TOKEN;
    },
  };
  await assert.rejects(
    draft({ threadId: "thread1", raw: "YWJj" }, limits),
    /google_operation_failed/,
  );
  assert.equal(draftAttempts, 1);
  assert.equal(
    (await createGoogleAccountConnector(settings).status()).connected,
    false,
  );
  assert.equal(local, 0);
});

test("draft validation rejects malformed mailboxes and unsafe text before provider calls", async (t) => {
  for (const patch of [{ to: ["a..b@example.com"] }, { to: ["a@-example.com"] },
    { subject: "a\x7fb" }, { body: "a\x00b" }]) {
    const f = fixture(t);
    Object.assign(f.job.request.input, patch);
    if (patch.to) f.job.request.resourceRefs.push("recipient:" + patch.to[0]);
    await assert.rejects(f.adapter.prepare(f.job.request, {
      ...f.job.authorization, resourceRefs: f.job.request.resourceRefs,
    }), { code: "invalid_request" });
    assert.deepEqual(f.calls, []);
  }
});

test("research checks owner scope and budget and revalidates after a replacement provider runs", async t => {
  let calls = 0;
  const id = "research.arxiv";
  const provider = {
    catalog: () => [{ id, availability: "available" }],
    async execute(operation, input, signal) {
      calls++;
      assert.equal(operation, id);
      assert.deepEqual(input, { query: "attention" });
      assert.equal(signal.aborted, false);
      return { papers: [], terms: [], python: "fixture" };
    },
  };
  const f = fixture(t, { provider });
  const { request, authorization } = f.job;
  Object.assign(request, { operation: id, input: { query: "attention" },
    budget: { maxDurationSeconds: 15, maxCostMicros: 0, maxToolCalls: 1 } });
  authorization.capabilities = [id];
  assert.equal((await f.executor.execute(f.job, f.check)).errorCode, "forbidden");
  request.resourceRefs = authorization.resourceRefs = ["project:research"];
  request.budget.maxToolCalls = 2;
  assert.equal((await f.executor.execute(f.job, f.check)).errorCode, "budget_exceeded");
  assert.equal(calls, 0);
  request.budget.maxToolCalls = 1;
  let checked = 0;
  const result = await f.executor.execute(f.job, () => ++checked === 1 ? f.check() : { allowed: false });
  assert.equal(result.errorCode, "grant_stale");
  assert.equal(result.result, undefined);
  assert.equal(calls, 1);
  assert.equal((await f.executor.execute(f.job, f.check)).state, "succeeded");
  assert.deepEqual(f.calls, []);
});

test("research never forwards caller code or malformed queries", async () => {
  const { createResearchProvider } = require("./delegation-research");
  let calls = 0;
  const p = createResearchProvider({ fetchImpl: () => { calls++; } });
  for (const [id, input] of [
    ["research.arxiv", { query: "https://invalid.example" }],
    ["compute.title_model", { titles: ["a", "b", "c"], code: "custom" }],
    ["compute.title_model", { titles: ["a", "b"] }],
    ["shell.exec", { query: "anything" }],
  ]) await assert.rejects(p.execute(id, input, AbortSignal.timeout(1000)), { code: "invalid_request" });
  assert.equal(calls, 0);
});

test("a mail outage cannot give the replacement harness mailbox access", async () => {
  const executor = createDelegationExecutor({
    ownerEmail: "member@example.invalid",
    adapter: { catalog: async () => { throw Error("offline"); } },
    provider: { catalog: () => ["research.arxiv", "google.mail.create_draft", "shell.exec"].map(id => ({ id })) },
  });
  const catalog = await executor.catalog();
  assert.equal(catalog.mailboxEmail, null);
  assert.deepEqual(catalog.capabilities.map(c => c.id), ["research.arxiv"]);
});

test("private desktop worker advertises the assigned member while named accounts must match", async t => {
  const { resolveWorkerOwner } = require("./delegation-executor");
  const local = "local-user@localhost", member = "owner@example.invalid";
  const ownerEmail = resolveWorkerOwner(member, local, local);
  assert.equal(ownerEmail, member);
  assert.equal(resolveWorkerOwner(undefined, member, null), member);
  assert.throws(() => resolveWorkerOwner(undefined, local, local), /forbidden/);
  assert.throws(() => resolveWorkerOwner("another@example.invalid", member, local), /forbidden/);
  assert.throws(() => resolveWorkerOwner(member, local, null), /forbidden/);
  const f = fixture(t);
  f.job.authorization.ownerEmail = local;
  assert.equal((await f.executor.execute(f.job, f.check)).errorCode, "grant_stale");
  assert.deepEqual(f.calls, []);
});
