"use strict";
const { createHash, randomBytes } = require("node:crypto");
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
function binding(job) {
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
  journal,
  now = () => Date.now(),
  runtimeGeneration = randomBytes(24).toString("hex"),
}) {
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
      !["google.mail.read_thread", "google.mail.create_draft"].includes(
        r.operation,
      ) ||
      !a.capabilities?.includes(r.operation)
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
    catalog: async () => ({ ...(await adapter.catalog()), runtimeGeneration }),
    async execute(job, revalidate) {
      try {
        const started = now();
        validate(job);
        const pin = binding(job),
          old = journal.read(job.id);
        const checked = await revalidate(job);
        if (
          !checked?.allowed ||
          JSON.stringify(checked.context) !== JSON.stringify(job.context) ||
          JSON.stringify(checked.authorization) !==
            JSON.stringify(job.authorization)
        )
          error("grant_stale");
        validate(job);
        if (old) {
          if (old.binding !== pin) error("idempotency_conflict");
          return old.state === "complete"
            ? old.result
            : {
                state: "reconciliation_required",
                errorCode: "reconciliation_required",
                receiptRefs: [],
              };
        }
        // Adapter checks current local account before any provider call. Resource bounds are narrowed to this job.
        const action = await adapter.prepare(job.request, {
          ...job.authorization,
          resourceRefs: job.request.resourceRefs,
        });
        const current = await revalidate(job);
        if (
          !current?.allowed ||
          JSON.stringify(current.context) !== JSON.stringify(job.context) ||
          JSON.stringify(current.authorization) !==
            JSON.stringify(job.authorization)
        )
          error("grant_stale");
        validate(job);
        journal.intent(job.id, pin);
        let result;
        try {
          result = await action.run(async () => {
            if (now() - started >= job.request.budget.maxDurationSeconds * 1000)
              error("budget_exceeded");
            const fresh = await revalidate(job);
            if (
              !fresh?.allowed ||
              JSON.stringify(fresh.context) !== JSON.stringify(job.context) ||
              JSON.stringify(fresh.authorization) !==
                JSON.stringify(job.authorization)
            )
              error("grant_stale");
            validate(job);
            const remainingMs =
              job.request.budget.maxDurationSeconds * 1000 - (now() - started);
            if (remainingMs <= 0) error("budget_exceeded");
            return { timeoutMs: Math.min(30000, remainingMs) };
          });
        } catch {
          const out = {
            state:
              action.effect === "write" ? "reconciliation_required" : "failed",
            errorCode:
              action.effect === "write"
                ? "reconciliation_required"
                : "provider_error",
            receiptRefs: [],
          };
          if (action.effect === "read") journal.complete(job.id, out);
          return out;
        }
        const out = {
          state: "succeeded",
          result,
          receiptRefs: result.draftId ? ["draft:" + result.draftId] : [],
        };
        journal.complete(job.id, out);
        return out;
      } catch (e) {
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
          ].includes(e.code)
            ? e.code
            : "provider_error",
          receiptRefs: [],
        };
      }
    },
  };
}
module.exports = { createDelegationExecutor };
