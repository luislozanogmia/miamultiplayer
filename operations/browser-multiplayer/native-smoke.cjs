"use strict";
// Actual pinned Electron + native browser owner; this is local automated
// evidence, not manual Mia UI or real Hermes acceptance.
const { app, BrowserWindow, ipcMain, nativeImage } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mia-browser-native-smoke-"));
app.setPath("userData", root); app.enableSandbox();
app.on("window-all-closed", () => {}); // allow disposable owner restart
const outcomes = [];
const failures = [];
const handlers = new Map();
const originalHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (name, callback) => { handlers.set(name, callback); originalHandle(name, callback); };
const deny = async (call, codes) => assert.rejects(Promise.resolve().then(call), error => codes.includes(error.code));
let server, window;
app.whenReady().then(async () => {
  const sourceRoot = path.resolve(process.env.MIA_TEST_SOURCE || path.join(__dirname, "../.."));
  const { createBrowser } = require(path.join(sourceRoot, "macos/src/browser.cjs"));
  const fixture = await import("./fixture-server.mjs");
  ({ server } = fixture.createFixtureServer());
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  window = new BrowserWindow({ width: 900, height: 650, show: process.env.MIA_TEST_VISIBLE === "1", webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } });
  await window.loadURL("data:text/html,<title>Disposable browser shell</title>");
  const statePath = path.join(root, "browser.json");
  const resolveActor = session => session === "fixture" ? { kind: "mia", workspace: "solo" } : null;
  let browser = createBrowser(window, () => "null", () => {}, { statePath, resolveActor });
  const protocol = (method, params) => browser.protocol(method, { ...params, actor_session: "fixture" });
  await deny(() => browser.protocol("status", {}), ["BROWSER_ACTOR_UNAVAILABLE"]);
  const command = (action, params = {}) => handlers.get("miaos-browser-command")({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, { action, ...params });
  command("layout", { visible: true, panelOpen: true, bounds: { x: 0, y: 0, width: 800, height: 600 } });
  const human = await protocol("tab_open", { url: `${origin}/human`, wait: "load" });
  const alpha = await protocol("tab_open", { url: `${origin}/worker-a`, wait: "load" });
  const beta = await protocol("tab_open", { url: `${origin}/worker-b`, wait: "load" });
  await protocol("tab_switch", { tab_id: human.tab_id });
  await protocol("eval", { tab_id: human.tab_id, script: "() => { const e=document.querySelector('#draft');e.value='preserved unfinished draft';e.focus();e.setSelectionRange(10,10);return true; }" });
  assert.ok(browser.actors && browser.execute, "candidate actor API must exist");
  const {group_id:groupId}=await protocol("group_create",{tab_id:alpha.tab_id,name:"Workers"});
  for(const tab of [beta,human]) await protocol("group_move_tab",{tab_id:tab.tab_id,group_id:groupId});
  const bind = (actorId, botId, tabId) => ({ actorId, botId, tabId, groupId, ownerId: "fixture-owner", taskId: "fixture-work" });
  const a = bind("worker-a", "bot-a", alpha.tab_id), b = bind("worker-b", "bot-b", beta.tab_id);
  browser.actors.bind(a); browser.actors.bind(b);
  assert.throws(() => browser.actors.bind(bind("competing-actor", "competing-bot", alpha.tab_id)), error => error.code === "TAB_ALREADY_BOUND");
  assert.throws(() => browser.actors.bind(bind("same-bot-other-tab", a.botId, human.tab_id)), error => error.code === "BOT_ALREADY_BOUND");
  const operation = (method, params = {}) => ({ method, params });
  const checked = async (binding, op) => {
    const v=await browser.validate(binding, op);
    return operation(op.method, { ...op.params, document_generation:v.documentGeneration,
      expected_url:v.url, ...(v.targetProof ? {__mia_target_proof:v.targetProof} : {}) });
  };
  const dispatch = async (binding, op) => browser.execute(binding, await checked(binding, op));
  await deny(() => protocol("read", { actor_id: a.actorId, tab_id: a.tabId }), ["TRUSTED_ACTOR_REQUIRED"]);
  await deny(() => browser.execute(a, operation("read", { tab_id: b.tabId })), ["TAB_NOT_OWNED"]);
  await deny(() => browser.execute({ ...a, ownerId: "other-owner" }, operation("read")), ["ACTOR_REVOKED"]);
  outcomes.push("actor/tab/owner spoof rejected");
  const [ra, rb] = await Promise.all([browser.execute(a, operation("read")), browser.execute(b, operation("read"))]);
  assert.match(JSON.stringify(ra), /ALPHA result 17/); assert.match(JSON.stringify(rb), /BETA result 29/);
  await dispatch(a, operation("fill", { selector: "#draft", value: "background worker fill" }));
  await browser.execute(b, operation("scroll", { amount: 400 }));
  assert.equal((await protocol("status")).active_tab_id, human.tab_id);
  const draft = await protocol("eval", { tab_id: human.tab_id, script: "() => ({value:document.querySelector('#draft').value,caret:document.querySelector('#draft').selectionStart,focused:document.activeElement.id})" });
  assert.deepEqual(draft.result, { value: "preserved unfinished draft", caret: 10, focused: "draft" });
  outcomes.push("background read/fill/scroll preserves human tab, draft and DOM caret");
  // Let the real compositor settle after initial native layout.
  await new Promise(resolve => setTimeout(resolve, 300));
  for (const binding of [a, b]) {
    try {
    const shot = await browser.execute(binding, operation("screenshot"));
    assert.equal(shot.tab_id, binding.tabId); assert.ok(shot.width > 100 && shot.height > 100);
    const image = nativeImage.createFromDataURL(shot.data_url), bitmap = image.toBitmap();
    const offset = (200 * image.getSize().width + 100) * 4;
    const [blue, green, red] = bitmap.subarray(offset, offset + 3);
    if (binding === a) assert.ok(red > green + 20 && red > blue + 20, "Alpha screenshot must be red fixture");
    else assert.ok(green > red + 20 && green > blue + 20, "Beta screenshot must be green fixture");
    } catch (error) { failures.push({ criterion: 10, actor: binding.actorId, error: error.message }); }
  }
  if (!failures.length) outcomes.push("hidden screenshot correct native pixels per worker, human selection unchanged");
  let snap = await browser.execute(a, operation("vacuum"));
  const choice = snap.elements.find(e => e.selector === "#draft").number;
  const stale = operation("fill", { choice, snapshot_id: snap.snapshot_id, value: "should not fill" });
  await browser.execute(a, operation("vacuum"));
  await deny(() => dispatch(a, stale), ["STALE_SNAPSHOT"]);
  await deny(() => dispatch(b, stale), ["STALE_SNAPSHOT"]);
  const fresh = await browser.execute(a, operation("vacuum"));
  await protocol("eval", { tab_id: a.tabId, script: "() => {let e=document.querySelector('#draft');e.replaceWith(e.cloneNode());return true;}" });
  // Target verification rejects a disconnected target before dispatch.
  await deny(() => dispatch(a, operation("fill", { choice, snapshot_id: fresh.snapshot_id, value: "should not fill" })), ["STALE_SNAPSHOT", "ELEMENT_NOT_FOUND"]);
  outcomes.push("snapshot reread, cross actor/tab, replaced DOM node fail closed");
  const click = operation("click", { selector: "#write", consequential: true });
  await deny(() => browser.execute(a, click), ["STALE_TARGET"]);
  const altered = await checked(a, click);
  altered.params.selector = "#local";
  await deny(() => browser.execute(a, altered), ["STALE_TARGET"]);
  let counter = await fetch(`${origin}/evidence`).then(r => r.json()); assert.equal(counter.writes.length, 0);
  // Exercise the real coordinator and Ask before do, with a simulated card response.
  // Native proofs bind targets; they do not record a person's consent.
  const { createGateState } = require(path.join(sourceRoot, "backend/ask-before-do"));
  const { createBrowserWorkCoordinator } = require(path.join(sourceRoot, "backend/browser-work-coordinator"));
  const gate = createGateState(), decisions = [], dispatched = [];
  let work = { id: "fixture-work", ownerId: a.ownerId, groupId, status: "working", epoch: 0,
    workers: [{ ...a, id: a.taskId, status: "working", epoch: 0 }], operations: [] };
  const coordinator = createBrowserWorkCoordinator({
    store: { get: () => structuredClone(work), put: next => { work = structuredClone(next); } },
    hermes: {}, authorizeGroup: async (owner, group) => owner === a.ownerId && group === groupId,
    resolveBot: async () => ({ ownerId: a.ownerId }), authorizeBrowser: gate.authorizeBrowser,
    browser: { validate: browser.validate, execute: (binding, op, context) => {
      dispatched.push(op); return browser.execute(binding, op, context);
    } },
  });
  const session = { sessionId: "fixture-session" };
  async function requestWrite(approved) {
    gate.bindTurn(session, { scope: "worker", conversationId: "chat", enabled: true, requester: a.ownerId,
      present: async card => {
        assert.match(card.summary, /^Click /);
        assert.equal(dispatched.length, 0);
        setImmediate(() => gate.answer({ id: card.id, requester: a.ownerId, approved }));
        return async status => decisions.push(status);
      } });
    return coordinator.executeOperation(a.ownerId, work.id, a.taskId, click, undefined, session);
  }
  await assert.rejects(requestWrite(false), /not approved/);
  assert.deepEqual(decisions, ["declined"]);
  assert.equal(dispatched.length, 0);
  assert.deepEqual((await fetch(`${origin}/evidence`).then(r => r.json())).writes, []);
  await requestWrite(true);
  assert.deepEqual(decisions, ["declined", "approved"]);
  assert.equal(dispatched.length, 1);
  const [accepted] = dispatched;
  await deny(() => browser.execute(a, accepted), ["STALE_TARGET"]);
  // DOM dispatch acknowledgement does not prove the asynchronous fetch arrived.
  const writeDeadline = Date.now() + 2000;
  do {
    counter = await fetch(`${origin}/evidence`).then(r => r.json());
    if (counter.writes.length) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < writeDeadline);
  assert.equal(counter.writes.length, 1);
  const replacedProof = await checked(a, click);
  await protocol("eval", { tab_id: a.tabId, script: "() => {let e=document.querySelector('#write');e.replaceWith(e.cloneNode(true));return true;}" });
  await deny(() => browser.execute(a, replacedProof), ["STALE_TARGET"]);
  counter = await fetch(`${origin}/evidence`).then(r => r.json()); assert.equal(counter.writes.length, 1);
  const isolatedSnap = await browser.execute(a, operation("vacuum"));
  await protocol("eval", { tab_id: a.tabId, script: "() => {globalThis.__miaBrowserSnapshots=new Map();return true;}" });
  const isolatedChoice = isolatedSnap.elements.find(e => e.selector === "#draft").number;
  await dispatch(a, operation("fill", { choice: isolatedChoice, snapshot_id: isolatedSnap.snapshot_id, value: "isolated map preserved" }));
  const isolatedValue = await protocol("eval", { tab_id: a.tabId, script: "() => document.querySelector('#draft').value" });
  assert.equal(isolatedValue.result, "isolated map preserved");
  outcomes.push("proof for replaced target denied; page cannot replace isolated snapshot map");
  const beforeNavigation = await checked(a, click);
  await dispatch(a, operation("navigate", { url: `${origin}/replacement`, wait: "load" }));
  await deny(() => browser.execute(a, beforeNavigation), ["TAB_NAVIGATED"]);
  outcomes.push("click proof required, change/reuse/navigation denied", "simulated Ask before do decline blocked dispatch, approval allowed one fixture write");
  // A real asynchronous page mutation holds Alpha's queue while Beta progresses.
  const delayed = operation("eval", { script: "async () => { await new Promise(r=>setTimeout(r,250));return 'settled'; }" });
  const first = dispatch(a, delayed);
  await new Promise(resolve => setTimeout(resolve, 25));
  const abort = new AbortController();
  const second = browser.execute(a, operation("scroll", { amount: 20 }), { signal: abort.signal });
  const deniedSecond = deny(() => second, ["CANCELLED"]);
  abort.abort();
  const other = browser.execute(b, operation("read"));
  assert.equal(await Promise.race([first.then(() => "alpha"), other.then(() => "beta")]), "beta");
  await first; await deniedSecond;
  await browser.execute(a, operation("scroll", { amount: 20 }));
  outcomes.push("different tab progresses while mutation queues; cancelled pending mutation releases queue");
  await dispatch(a, operation("navigate", { url: `${origin}/worker-a`, wait: "load" }));
  const blocker = dispatch(a, delayed);
  await new Promise(resolve => setTimeout(resolve, 25));
  const pending = new AbortController();
  const queued = browser.execute(a, await checked(a,operation("click",{selector:"#local"})),{signal:pending.signal});
  const deniedQueued = deny(() => queued, ["CANCELLED"]);
  pending.abort();
  await blocker; await deniedQueued;
  const clickCount = await protocol("eval", { tab_id: a.tabId, script: "() => document.querySelector('#count').textContent" });
  assert.equal(clickCount.result, "0");
  outcomes.push("cancellation while queued prevents DOM dispatch");
  const late = dispatch(a, delayed);
  const lateDenied = deny(() => late, ["ACTOR_REVOKED"]);
  await new Promise(resolve => setTimeout(resolve, 25));
  const stoppedQueued = browser.execute(a, operation("scroll", { amount: 20 }));
  const queueDenied = deny(() => stoppedQueued, ["ACTOR_REVOKED"]);
  browser.actors.revoke(a.actorId);
  await lateDenied; await queueDenied;
  await deny(() => browser.execute(a, operation("read")), ["ACTOR_REVOKED"]);
  const released = bind("released-actor", "released-bot", a.tabId);
  browser.actors.bind(released); browser.actors.revoke(released.actorId);
  outcomes.push("exclusive tab claim; revocation releases claim, suppresses late result and queued execution");
  browser.actors.revoke(b.actorId);
  // Wait out the native tab activity guard before reorganizing the group.
  await new Promise(resolve => setTimeout(resolve, 2600));
  await protocol("group_rename",{group_id:groupId,name:"Persistent Research"});
  await protocol("group_move_tab",{tab_id:human.tab_id,group_id:null});
  await protocol("tab_switch",{tab_id:beta.tab_id});
  const expectedGroups=(await protocol("group_list")).groups;
  assert.ok(expectedGroups.some(group=>group.name==="Persistent Research"));
  await browser.prepareToClose(); browser.persist();
  window.destroy();
  window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } });
  await window.loadURL("data:text/html,<title>Disposable browser shell</title>");
  browser = createBrowser(window, () => "null", () => {}, { statePath, resolveActor });
  const restored=await protocol("group_list");
  assert.equal(restored.selected_group_id,groupId);
  assert.deepEqual(restored.groups.map(g=>[g.name,g.tabs.map(t=>t.url)]),expectedGroups.map(g=>[g.name,g.tabs.map(t=>t.url)]));
  assert.equal(restored.ungrouped_tabs.length,1);
  outcomes.push("group membership, order, name and selection survive native owner restart");
  console.log(JSON.stringify({ evidenceClass: "local", outcomes, failures, limitations: ["not integrated Mia frontend", "not manual UI", "no real Hermes/model execution", "no coordinator Stop/restart proof"] }));
  window.destroy(); await new Promise(resolve => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); app.exit(failures.length ? 1 : 0);
}).catch(async error => {
  console.error(JSON.stringify({ evidenceClass: "local", outcomes, failure: error.message, code: error.code || null }));
  if (window && !window.isDestroyed()) window.destroy();
  if (server) server.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  app.exit(1);
});
app.on("will-quit", () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
