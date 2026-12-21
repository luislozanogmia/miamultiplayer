"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the actual main-process resolver without starting Electron or a backend.
function resolver(logged = []) {
  const source = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8");
  const start = source.indexOf("// Asks the backend which bot a Ghost request's Hermes session belongs to,");
  const end = source.indexOf("async function startGhostBridge()", start);
  const context = { backendUrl: "http://127.0.0.1:4870", URL, AbortSignal, Date, Map, path, desktopLog: line => logged.push(line) };
  vm.runInNewContext(source.slice(start, end), context);
  return context.resolveBrowserActor;
}
const windowWith = fetch => ({ isDestroyed: () => false, webContents: { session: { fetch } } });

test("failed, unknown and malformed actor lookups reject and recover without a cached Mia identity", async () => {
  for (const fail of [async () => ({ ok: false, status: 401 }), async () => ({ ok: false, status: 503 }),
    async () => { throw new Error("timeout"); }, async () => ({ ok: true, json: async () => ({ actor: null }) }),
    async () => ({ ok: true, json: async () => ({ actor: { kind: "mia", botId: "bot-a", workspace: "solo" } }) }),
    // An identity without the workspace its run belongs to is never trusted.
    async () => ({ ok: true, json: async () => ({ actor: { kind: "bot", botId: "bot-a", name: "A" } }) }),
    async () => ({ ok: true, json: async () => ({ actor: { kind: "bot", botId: "bot-a", name: "A", workspace: "../solo" } }) })]) {
    const lookup = resolver(); let calls = 0;
    const window = windowWith(async () => ++calls === 1 ? fail() : { ok: true, json: async () => ({ actor: { kind: "bot", botId: "bot-a", name: "A", workspace: "solo" } }) });
    await assert.rejects(lookup(window, "live-session"), /verify|unavailable/i);
    assert.equal((await lookup(window, "live-session")).botId, "bot-a");
    assert.equal(calls, 2, "retry resolves the actor instead of reusing a failed null");
  }
});

test("verified Mia and bot identities are rechecked for each command and the app-session fetch is bounded", async () => {
  for (const actor of [{ kind: "mia", workspace: "solo" }, { kind: "bot", botId: "bot-a", name: "A", workspace: "hub_" + "a".repeat(32), folders: ["/data/mia/bots/A"] }]) {
    const lookup = resolver(); let calls = 0;
    const window = windowWith(async (_url, options) => {
      calls++; assert.equal(options.credentials, "include"); assert.equal(options.redirect, "error");
      assert.equal(options.headers.Origin, "http://127.0.0.1:4870"); assert.ok(options.signal);
      return { ok: true, json: async () => ({ actor }) };
    });
    assert.deepEqual(JSON.parse(JSON.stringify(await lookup(window, "known-session"))), actor);
    assert.deepEqual(JSON.parse(JSON.stringify(await lookup(window, "known-session"))), actor);
    assert.equal(calls, 2);
  }
  const lookup = resolver(); await assert.rejects(lookup(null, "session"), /verify|unavailable/i);
});

test("a bot identity keeps only absolute folders, at most four; Mia gets none", async () => {
  const lookup = resolver();
  const folders = ["/a", "relative", 7, "/b", "/c", "/d", "/e", "/" + "x".repeat(5000)];
  const bot = await lookup(windowWith(async () => ({ ok: true, json: async () => ({ actor: { kind: "bot", botId: "bot-a", workspace: "solo", folders } }) })), "s");
  assert.deepEqual(JSON.parse(JSON.stringify(bot.folders)), ["/a", "/b", "/c", "/d"]);
  const mia = await lookup(windowWith(async () => ({ ok: true, json: async () => ({ actor: { kind: "mia", workspace: "solo", folders } }) })), "s");
  assert.equal(mia.folders, undefined);
});

test("a previously verified session is refused as soon as the backend expires it", async () => {
  const lookup = resolver();
  let calls = 0;
  const window = windowWith(async () => ({ ok: true, json: async () =>
    ++calls === 1 ? { actor: { kind: "bot", botId: "bot-a", workspace: "solo" } } : { actor: null } }));
  assert.equal((await lookup(window, "finished-run")).botId, "bot-a");
  await assert.rejects(lookup(window, "finished-run"), /verify|unavailable/i);
});

test("each refusal logs which check failed, never the session", async () => {
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  for (const [fetch, reason] of [
    [async () => ({ ok: false, status: 401 }), "backend answered 401"],
    [async () => { throw timeout; }, "backend took over 3s"],
    [async () => { throw new TypeError("net"); }, "request failed (TypeError)"],
    [async () => ({ ok: true, json: async () => { throw new SyntaxError("bad"); } }), "backend answer was not JSON"],
    [async () => ({ ok: true, json: async () => ({ actor: null, reason: "run_ended" }) }), "backend knows no live run for this session (run_ended)"],
    [async () => ({ ok: true, json: async () => ({ actor: { kind: "bot", botId: "b" } }) }), "run has no valid workspace"],
    [async () => ({ ok: true, json: async () => ({ actor: { kind: "other", workspace: "solo" } }) }), "unknown identity kind"],
  ]) {
    const logged = [];
    await assert.rejects(resolver(logged)(windowWith(fetch), "live-session"), /verify/);
    assert.deepEqual(logged, [`browser actor refused: ${reason}`]);
  }
  const logged = [];
  await assert.rejects(resolver(logged)(null, "live-session"), /verify/);
  assert.deepEqual(logged, ["browser actor refused: no app window"]);
  const quiet = [];
  await resolver(quiet)(windowWith(async () => ({ ok: true, json: async () => ({ actor: { kind: "mia", workspace: "solo" } }) })), "s");
  assert.deepEqual(quiet, [], "a verified session logs nothing");
});

test("cloud display uses its own child pipe and never falls back to renderer cookies", async () => {
  const source = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8");
  const child = new (require("node:events").EventEmitter)();
  child.connected = true;
  child.send = (msg, done) => {
    assert.equal(msg.op, "actor");
    done();
    child.emit("message", { type: "display.answer", id: msg.id + 1, result: { actor: { kind: "mia", workspace: "solo" } } });
    child.emit("message", { type: "display.answer", id: msg.id, result: { actor: { kind: "bot", botId: "bot-a", workspace: "multiplayer_test" } } });
  };
  const context = { backendProcess: child, backendUrl: "http://localhost", process: { env: { MIA_FULL_BROWSER_DIR: "test" } }, setTimeout, clearTimeout, desktopLog() {}, path };
  vm.runInNewContext(source.slice(source.indexOf("let displayRequestId ="), source.indexOf("async function startGhostBridge()")), context);
  let calls = 0;
  const window = windowWith(() => { calls++; });
  assert.equal((await context.resolveBrowserActor(window, "live")).botId, "bot-a");
  child.connected = false;
  await assert.rejects(context.resolveBrowserActor(window, "live"), /verify/);
  assert.equal(calls, 0);
  assert.equal(child.listenerCount("message"), 0);
});
