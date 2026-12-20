"use strict";
const error = (code) => {
  throw Object.assign(Error(code), { code });
};
const ID = /^[A-Za-z0-9_-]{1,200}$/,
  EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$/;
function closed(o, keys) {
  if (
    !o ||
    typeof o !== "object" ||
    Array.isArray(o) ||
    Object.keys(o).some((k) => !keys.includes(k))
  )
    error("invalid_request");
}
const threadSchema = { type: "string", pattern: "^[A-Za-z0-9_-]{1,200}$" };
const INPUT_SCHEMAS = {
  "google.mail.read_thread": {
    type: "object",
    additionalProperties: false,
    properties: { threadId: threadSchema },
    required: ["threadId"],
  },
  "google.mail.create_draft": {
    type: "object",
    additionalProperties: false,
    properties: {
      threadId: threadSchema,
      to: {
        type: "array",
        minItems: 1,
        maxItems: 10,
        items: { type: "string", format: "email" },
      },
      subject: { type: "string", minLength: 1, maxLength: 300 },
      body: { type: "string", minLength: 1, maxLength: 8000 },
      replyTo: { type: "string", format: "email" },
    },
    required: ["threadId", "to", "subject", "body"],
  },
};
function createGoogleDelegationAdapter({ connectorFor, ownerEmail }) {
  async function account() {
    const connector = connectorFor(ownerEmail);
    if (!connector) return null;
    const s = await connector.status();
    return s.connected &&
      typeof s.googleEmail === "string" &&
      EMAIL.test(s.googleEmail) &&
      s.connectionRevision
      ? {
          connector,
          email: s.googleEmail.toLowerCase(),
          revision: s.connectionRevision,
        }
      : null;
  }
  function catalogItem(id, title, effect, available) {
    return {
      version: 1,
      id,
      schemaVersion: 1,
      title,
      effect,
      availability: available ? "available" : "disconnected",
      approvalModes: ["each_action", "standing"],
      inputSchema: INPUT_SCHEMAS[id],
      outputSchema: { type: "object" },
      resourceKinds: ["mailbox", "thread", "recipient"],
      reconciliation: effect === "read" ? "read_only" : "manual",
    };
  }
  return {
    async catalog() {
      const a = await account();
      return {
        ownerEmail,
        mailboxEmail: a?.email || "",
        connectionRevision: a?.revision || "",
        capabilities: [
          catalogItem(
            "google.mail.read_thread",
            "Read an approved mail thread",
            "read",
            !!a,
          ),
          catalogItem(
            "google.mail.create_draft",
            "Create an approved mail draft",
            "write",
            !!a,
          ),
        ],
      };
    },
    async prepare(request, authorization) {
      const a = await account();
      if (!a) error("runtime_offline");
      if (
        a.email !== authorization.mailboxEmail ||
        a.revision !== authorization.connectionRevision
      )
        error("connection_changed");
      const refs = new Set(authorization.resourceRefs);
      if (!refs.has("mailbox:" + a.email)) error("forbidden");
      const i = request.input;
      closed(
        i,
        request.operation === "google.mail.read_thread"
          ? ["threadId"]
          : ["threadId", "to", "subject", "body", "replyTo"],
      );
      if (!ID.test(i.threadId || "") || !refs.has("thread:" + i.threadId))
        error("forbidden");
      const get = async (guard) => {
        await guard();
        const current = await account();
        if (
          !current ||
          current.revision !== a.revision ||
          current.email !== a.email
        )
          error("connection_changed");
        const limits = await guard();
        return a.connector.runOperation(
          "gmail.threads.get",
          [
            "--params",
            JSON.stringify({ userId: "me", id: i.threadId, format: "full" }),
          ],
          limits,
        );
      };
      if (request.operation === "google.mail.read_thread")
        return {
          effect: "read",
          async run(guard) {
            const t = await get(guard);
            if (
              t.id !== i.threadId ||
              !Array.isArray(t.messages) ||
              t.messages.length > 100
            )
              error("provider_error");
            const result = {
              threadId: t.id,
              messages: t.messages.map((m) => {
                if (!ID.test(m.id || "") || m.threadId !== i.threadId)
                  error("provider_error");
                return {
                  id: m.id,
                  threadId: m.threadId,
                  snippet: String(m.snippet || "").slice(0, 2000),
                  headers: (m.payload?.headers || [])
                    .filter((h) =>
                      [
                        "from",
                        "to",
                        "subject",
                        "date",
                        "message-id",
                        "in-reply-to",
                        "references",
                      ].includes(String(h.name).toLowerCase()),
                    )
                    .map((h) => ({
                      name: String(h.name).slice(0, 80),
                      value: String(h.value).slice(0, 2000),
                    })),
                  body: readBody(m.payload),
                };
              }),
            };
            if (Buffer.byteLength(JSON.stringify(result)) > 200000)
              error("budget_exceeded");
            return result;
          },
        };
      if (request.operation !== "google.mail.create_draft")
        error("unsupported_capability");
      if (
        !Array.isArray(i.to) ||
        !i.to.length ||
        i.to.length > 10 ||
        i.to.some(
          (v) =>
            typeof v !== "string" ||
            !EMAIL.test(v) ||
            !refs.has("recipient:" + v.toLowerCase()),
        ) ||
        typeof i.subject !== "string" ||
        !i.subject.trim() ||
        i.subject.length > 300 ||
        /[\r\n\x00-\x1f]/.test(i.subject) ||
        typeof i.body !== "string" ||
        !i.body.trim() ||
        Buffer.byteLength(i.body) > 8000 ||
        (i.replyTo !== undefined &&
          (typeof i.replyTo !== "string" ||
            !EMAIL.test(i.replyTo) ||
            i.replyTo.toLowerCase() !== a.email))
      )
        error("invalid_request");
      return {
        effect: "write",
        async run(guard) {
          const t = await get(guard);
          if (t.id !== i.threadId) error("provider_error");
          const last = t.messages?.at(-1),
            headers = last?.payload?.headers || [],
            mid = headers.find(
              (h) => h.name.toLowerCase() === "message-id",
            )?.value;
          if (!mid || !/^<[^\s<>\r\n]{1,300}>$/.test(mid))
            error("provider_error");
          const raw = Buffer.from(
            [
              "From: " + a.email,
              "To: " + i.to.join(", "),
              "Reply-To: " + a.email,
              "Subject: " + encodedSubject(i.subject),
              "In-Reply-To: " + mid,
              "References: " + mid,
              "MIME-Version: 1.0",
              "Content-Type: text/plain; charset=UTF-8",
              "Content-Transfer-Encoding: base64",
              "",
              Buffer.from(i.body)
                .toString("base64")
                .match(/.{1,76}/g)
                .join("\r\n"),
            ].join("\r\n"),
          ).toString("base64url");
          await guard();
          const current = await account();
          if (
            !current ||
            current.revision !== a.revision ||
            current.email !== a.email
          )
            error("connection_changed");
          const limits = await guard();
          const d = await a.connector.runOperation(
            "gmail.drafts.create",
            [
              "--params",
              JSON.stringify({ userId: "me" }),
              "--json",
              JSON.stringify({ message: { threadId: i.threadId, raw } }),
            ],
            limits,
          );
          if (!ID.test(d.id || "") || !ID.test(d.message?.id || ""))
            error("provider_error");
          return {
            draftId: d.id,
            messageId: d.message.id,
            threadId: i.threadId,
          };
        },
      };
    },
  };
}
function readBody(payload) {
  const result = [];
  function visit(p, depth) {
    if (!p || depth > 5 || result.length > 10) return;
    if (p.mimeType === "text/plain" && typeof p.body?.data === "string")
      result.push(
        Buffer.from(p.body.data.slice(0, 40000), "base64url")
          .toString("utf8")
          .slice(0, 16000),
      );
    for (const part of (p.parts || []).slice(0, 20)) visit(part, depth + 1);
  }
  visit(payload, 0);
  return result.join("\n").slice(0, 16000);
}
function encodedSubject(value) {
  const words = [];
  let chunk = "";
  for (const char of value) {
    if (Buffer.byteLength(chunk + char) > 42) {
      words.push("=?UTF-8?B?" + Buffer.from(chunk).toString("base64") + "?=");
      chunk = "";
    }
    chunk += char;
  }
  if (chunk)
    words.push("=?UTF-8?B?" + Buffer.from(chunk).toString("base64") + "?=");
  return words.join("\r\n ");
}
module.exports = { createGoogleDelegationAdapter, INPUT_SCHEMAS };
