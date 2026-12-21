"use strict";
const { createHash, randomBytes } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const error = (code) => {
  throw Object.assign(Error(code), { code });
};
const contextKeys = [
  "version",
  "teamId",
  "appId",
  "userId",
  "runtimeId",
  "grantId",
  "grantRevision",
  "connectionRevision",
];
const scalar = (v) =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 256 &&
  !/[\x00-\x1f]/.test(v);
// Match the broker's JSON encoding, including lexicographic numeric-looking keys.
function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
      .join(",") +
    "}"
  );
}
function digest(value) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
function uncertain() {
  return {
    state: "reconciliation_required",
    errorCode: "reconciliation_required",
    receiptRefs: [],
  };
}
function success(result) {
  return {
    state: "succeeded",
    result,
    receiptRefs: result.draftId ? ["draft:" + result.draftId] : [],
  };
}
// Recognize pre-migration receipts without weakening the new broker digest check.
function legacyBinding(job) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        request: job.request,
        context: job.context,
        authorization: job.authorization,
      }),
    )
    .digest("hex");
}
function createDelegationExecutor({
  ownerEmail,
  adapter,
  provider,
  journal,
  dispatchDelegatedDraft,
  now = () => Date.now(),
  runtimeGeneration = randomBytes(24).toString("hex"),
}) {
  // Only registered non-mail operations may be replaced by a harness.
  const extensions = (provider?.catalog() ?? []).filter(item =>
    ["research.arxiv", "compute.title_model"].includes(item.id));
  const handles = id => extensions.some(item => item.id === id && item.availability === "available");
  function validate(job) {
    const { request: r, context: c, authorization: a } = job || {};
    if (
      !scalar(job?.id) ||
      !scalar(job?.leaseToken) ||
      !r ||
      r.version !== 1 ||
      r.kind !== "operation" ||
      r.schemaVersion !== 1 ||
      Object.keys(r).some(
        (k) =>
          ![
            "version",
            "kind",
            "connectionId",
            "idempotencyKey",
            "resourceRefs",
            "resultAudience",
            "expiresInSeconds",
            "budget",
            "approvalRef",
            "operation",
            "schemaVersion",
            "input",
          ].includes(k),
      )
    )
      error("invalid_request");
    if (
      !c ||
      r.connectionId !== c.grantId ||
      Object.keys(c).length !== contextKeys.length ||
      contextKeys.some((k) => (k === "version" ? c[k] !== 1 : !scalar(c[k])))
    )
      error("forbidden");
    if (
      !a ||
      a.ownerEmail !== ownerEmail ||
      a.runtimeGeneration !== runtimeGeneration ||
      a.grantRevision !== c.grantRevision ||
      a.connectionRevision !== c.connectionRevision ||
      !Number.isFinite(Date.parse(a.expiresAt)) ||
      Date.parse(a.expiresAt) <= now()
    )
      error("grant_stale");
    if (
      (!handles(r.operation) && !["google.mail.read_thread", "google.mail.create_draft"].includes(r.operation)) ||
      !Array.isArray(a.capabilities) ||
      !a.capabilities.includes(r.operation)
    )
      error("unsupported_capability");
    if (
      !Array.isArray(r.resourceRefs) ||
      !Array.isArray(a.resourceRefs) ||
      r.resourceRefs.some((v) => !scalar(v) || !a.resourceRefs.includes(v))
    )
      error("forbidden");
    if (
      (r.resultAudience && r.resultAudience !== "owner") ||
      !r.budget ||
      r.budget.maxCostMicros !== 0 ||
      !Number.isInteger(r.budget.maxDurationSeconds) ||
      r.budget.maxDurationSeconds < 1 ||
      r.budget.maxDurationSeconds > 120 ||
      !Number.isInteger(r.budget.maxToolCalls) ||
      r.budget.maxToolCalls < 1 ||
      r.budget.maxToolCalls > 2
    )
      error("budget_exceeded");
    if (r.operation === "google.mail.create_draft" && r.budget.maxToolCalls < 2)
      error("budget_exceeded");
  }
  return {
    async catalog() {
      let mail;
      try { mail = await adapter.catalog(); }
      catch (err) {
        if (!extensions.length) throw err;
        // Withdraw mail access on connector faults while keeping research available.
        mail = { mailboxEmail: null };
      }
      if (!extensions.length) return { ...mail, runtimeGeneration };
      if (!mail.mailboxEmail) return {
        ownerEmail, mailboxEmail: null, runtimeGeneration,
        connectionRevision: "research-v1", capabilities: extensions,
      };
      return { ...mail, runtimeGeneration, capabilities: [...mail.capabilities, ...extensions] };
    },
    async execute(claim, revalidate) {
      let writeIntent = false;
      try {
        const started = now();
        // Neither a caller nor a check callback can change the approved operation in flight.
        const job = structuredClone(claim);
        validate(job);
        const { request, context, authorization } = job;
        const pin = digest({ request, context, authorization });
        const isWrite = request.operation === "google.mail.create_draft";
        async function check() {
          const checked = await revalidate(structuredClone(job));
          if (
            checked?.allowed !== true ||
            checked.requestDigest !== digest(request) ||
            !isDeepStrictEqual(checked.context, context) ||
            !isDeepStrictEqual(checked.authorization, authorization) ||
            digest({ request, context, authorization }) !== pin
          )
            error("grant_stale");
          validate(job);
        }
        await check();
        if (handles(request.operation)) {
          if (!isDeepStrictEqual(request.resourceRefs, ["project:research"]) ||
              !isDeepStrictEqual(authorization.resourceRefs, request.resourceRefs)) error("forbidden");
          const b = request.budget;
          const deadline = Math.min(started + b.maxDurationSeconds * 1000, Date.parse(authorization.expiresAt));
          const remaining = deadline - now();
          if (b.maxDurationSeconds > 30 || b.maxToolCalls !== 1 || remaining <= 0) error("budget_exceeded");
          const signal = AbortSignal.timeout(remaining);
          const result = await provider.execute(request.operation, structuredClone(request.input), signal);
          await check();
          if (signal.aborted || now() >= deadline) error("budget_exceeded");
          return success(result);
        }
        let old;
        try {
          old = journal.read(job.id);
        } catch (err) {
          // An unreadable receipt cannot establish that a prior write never ran.
          if (isWrite) return uncertain();
          throw err;
        }
        if (old) {
          if (old.binding !== pin && old.binding !== legacyBinding(job))
            error("idempotency_conflict");
          // The broker owns the read result. Never retain or re-fetch mail for replay.
          if (!isWrite) error("idempotency_conflict");
          if (old.state !== "complete" || !old.result) return uncertain();
          return success({
            draftId: old.result.draftId,
            messageId: old.result.messageId,
            threadId: request.input.threadId,
          });
        }
        const action = await adapter.prepare(request, {
          ...authorization,
          resourceRefs: request.resourceRefs,
        });
        if (action.effect !== (isWrite ? "write" : "read"))
          error("invalid_request");
        await check();
        writeIntent = isWrite;
        await journal.intent(job.id, pin);
        const guard = async () => {
          if (now() - started >= request.budget.maxDurationSeconds * 1000)
            error("budget_exceeded");
          await check();
          const remainingMs =
            request.budget.maxDurationSeconds * 1000 - (now() - started);
          if (remainingMs <= 0) error("budget_exceeded");
          return { timeoutMs: Math.min(30000, remainingMs) };
        };
        // This one-shot closure captures the verified job, digest, lease and
        // connection. The adapter supplies only the generated MIME payload.
        let available = isWrite;
        const draft = async (raw) => {
          if (!available || !dispatchDelegatedDraft) error("forbidden");
          available = false;
          const limits = await guard();
          return dispatchDelegatedDraft(
            { threadId: request.input.threadId, raw },
            {
              ...limits,
              expectedConnectionRevision: authorization.connectionRevision,
              expectedMailboxEmail: authorization.mailboxEmail,
              beforeProvider: guard,
            },
          );
        };
        let result;
        try {
          result = await action.run(guard, isWrite ? draft : undefined);
        } finally {
          available = false;
        }
        await check();
        const receipt = isWrite
          ? { draftId: result.draftId, messageId: result.messageId }
          : null;
        await journal.complete(job.id, receipt);
        return success(result);
      } catch (e) {
        // A lost commit acknowledgement is just as ambiguous as a provider timeout.
        if (writeIntent) return uncertain();
        return {
          state: "failed",
          errorCode: [
            "invalid_request",
            "forbidden",
            "grant_stale",
            "connection_changed",
            "unsupported_capability",
            "budget_exceeded",
            "runtime_offline",
            "idempotency_conflict",
          ].includes(e?.code)
            ? e.code
            : "provider_error",
          receiptRefs: [],
        };
      }
    },
  };
}
// Only a private local profile may use a distinct platform identity. A named
// account must already match, and the broker still checks the member credential.
function resolveWorkerOwner(member, profile, localPrincipal) {
  if (!localPrincipal && member === undefined) return profile;
  if (!scalar(member) || !/^[^@\s]+@[^@\s]+$/.test(member) ||
      (profile !== member && profile !== localPrincipal)) error("forbidden");
  return member;
}
module.exports = { createDelegationExecutor, resolveWorkerOwner };
