import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

function route() {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const start = source.indexOf('function browserWorkspaceForConversation(');
  const end = source.indexOf('// Per-session chain', start);
  const sessions = new Map(); const shared = new Map(); const calls = []; let handler;
  const requireAuth = () => {};
  // Scheduled runs going on now, by the session the run's commands send.
  const scheduled = new Map(); const botChats = new Map(); const inactive = new Set();
  // Conversations: Solo ones live in the Solo company; 'company' is the local team space.
  const context = { String, Date, path, nativeGatewaySessionConversations: sessions, sharedBotRunSessions: shared, requireAuth,
    conn: {}, cronSync: { activeBotCronRunForSession: (conn, session) => { if (session === 'broken') throw new Error('unreadable'); return scheduled.get(session) || null; } },
    ownerOf: record => String(record.owner).toLowerCase(), sameOwner: (record, email) => String(record.owner).toLowerCase() === String(email || '').toLowerCase(),
    isActiveWorkspaceUser: email => !inactive.has(email), workspaceIdForRecord: record => record.workspaceId, nativeBotConversation: bot => botChats.get(bot.id) || null,
    DEFAULT_WORKSPACE_ID: 'multiplayer_test', nativeCompanyId: (workspace, email) => workspace + ':' + email,
    app: { get: (path, auth, callback) => { assert.equal(path, '/api/browser/actor'); assert.equal(auth, requireAuth); handler = callback; } },
    nativeConversationService: { getConversation: input => { calls.push(input); if (input.principal.principalId !== 'owner@example.test') throw new Error('denied'); return { id: input.conversationId, metadata: input.conversationId === 'team-chat' ? { teamWorkspace: 'hub_' + 'b'.repeat(32) } : {} }; } } };
  vm.runInNewContext(source.slice(start, end), context);
  const invoke = (session, email = 'owner@example.test') => {
    let response; const res = { status: () => res, json: value => { response = JSON.parse(JSON.stringify(value)); } };
    handler({ query: { session }, userEmail: email }, res); return response;
  };
  return { sessions, shared, calls, invoke, context, scheduled, botChats, inactive };
}

test('a scheduled run of a bot uses the browser as that bot, for its owner, while the run is going', () => {
  const h = route();
  const session = 'cron_job-1_20261116_090000';
  const bot = { id: 'pr-merger', name: 'PR Merger', owner: 'Owner@example.test', workspaceId: 'solo' };
  h.scheduled.set(session, { bot, jobId: 'job-1', folders: ['/data/mia/bots/PR Merger', '/data/packages/pr-merger', 'relative'] });
  assert.deepEqual(h.invoke(session), { actor: { kind: 'bot', botId: 'pr-merger', name: 'PR Merger', workspace: 'solo',
    folders: ['/data/mia/bots/PR Merger', '/data/packages/pr-merger'] } });
  h.sessions.set('own-chat', { companyId: 'solo:owner@example.test', conversationId: 'bot-private', botId: 'pr-merger', agentName: 'PR Merger',
    agent: bot, browserActiveUntil: Date.now() + 60_000 });
  const chat = h.invoke('own-chat').actor, run = h.invoke(session).actor;
  assert.equal(run.botId, chat.botId, 'one bot, one tab group');
  assert.equal(run.workspace, chat.workspace, 'the run works in the browser of the bot\'s own chat');
  assert.deepEqual(h.invoke(session, 'stranger@example.test'), { actor: null, reason: 'unknown_session' }, 'only the bot\'s owner');
  h.inactive.add('owner@example.test');
  assert.deepEqual(h.invoke(session), { actor: null, reason: 'unknown_session' }, 'an owner who left has no runs here');
  h.inactive.clear();
  h.botChats.set('pr-merger', { id: 'team-chat', metadata: { teamWorkspace: 'hub_' + 'b'.repeat(32) } });
  assert.equal(h.invoke(session).actor.workspace, 'hub_' + 'b'.repeat(32), 'a company bot\'s run is that company\'s');
  h.scheduled.delete(session);
  assert.deepEqual(h.invoke(session), { actor: null, reason: 'unknown_session' }, 'a finished run cannot reuse its session');
  assert.deepEqual(h.invoke('broken'), { actor: null, reason: 'unknown_session' }, 'an unreadable run list names nobody');
  assert.equal(h.calls.length, 1, 'a scheduled run never acquires a conversation principal');
});

test('an automation made in a company runs in that company, whichever chat the bot calls home', () => {
  const h = route();
  const team = 'hub_' + 'd'.repeat(32);
  const session = 'cron_job-2_20261117_130000';
  const bot = { id: 'admin-bot', name: 'Admin Bot', owner: 'owner@example.test', workspaceId: 'solo' };
  h.scheduled.set(session, { bot, automation: { id: 'whatsapp', teamWorkspace: team }, folders: [] });
  assert.equal(h.invoke(session).actor.workspace, team, 'the company the automation was made in, not Solo');
  h.scheduled.set(session, { bot, automation: { id: 'whatsapp', teamWorkspace: 'solo' }, folders: [] });
  assert.equal(h.invoke(session).actor.workspace, 'solo', 'only a company id counts as a mark');
});

test('an automation belongs to one workspace: Mia keeps its mark and shows it only there', () => {
  const h = route();
  const team = 'hub_' + 'e'.repeat(32);
  h.context.botVisibleInWorkspace = (record, req) => record.workspaceId === (req.query.workspace || 'multiplayer_test');
  const bot = { id: 'admin-bot', owner: 'owner@example.test', workspaceId: 'solo',
    automations: [{ id: 'old', teamWorkspace: team }, { id: 'solo-one' }] };
  const fromCompany = { headers: { 'x-miaos-workspace': team }, query: {}, userEmail: 'owner@example.test' };
  const record = { ...bot, automations: [{ id: 'old' }, { id: 'solo-one', teamWorkspace: team }, { id: 'new' }] };
  h.context.stampAutomationWorkspaces(record, bot, fromCompany);
  assert.deepEqual(record.automations.map((automation) => automation.teamWorkspace),
    [team, undefined, team], 'an edit keeps the mark, a request cannot set it, a new one takes the company on screen');
  const companyScreen = { query: { workspace: 'solo', team }, headers: {}, userEmail: 'owner@example.test' };
  const soloScreen = { query: { workspace: 'solo' }, headers: {}, userEmail: 'owner@example.test' };
  const otherCompany = { query: { workspace: 'solo', team: 'hub_' + 'f'.repeat(32) }, headers: {}, userEmail: 'owner@example.test' };
  const [company, solo] = bot.automations;
  assert.equal(h.context.automationVisibleHere(bot, company, companyScreen), true);
  assert.equal(h.context.automationVisibleHere(bot, company, soloScreen), false);
  assert.equal(h.context.automationVisibleHere(bot, company, otherCompany), false);
  assert.equal(h.context.automationVisibleHere(bot, company, { ...companyScreen, userEmail: 'stranger@example.test' }), false);
  assert.equal(h.context.automationVisibleHere(bot, solo, soloScreen), true);
  assert.equal(h.context.automationVisibleHere(bot, solo, companyScreen), false);
  const teamBot = { ...bot, workspaceId: 'multiplayer_test' };
  const fresh = { ...teamBot, automations: [{ id: 'new' }] };
  h.context.stampAutomationWorkspaces(fresh, { ...teamBot, automations: [] }, fromCompany);
  assert.equal(fresh.automations[0].teamWorkspace, undefined, 'only a bot of your own list works in a company\'s My Bots chat');
});

test('an automation keeps posting to the chat it was made in while that chat is live', () => {
  const h = route();
  const team = 'hub_' + 'a'.repeat(32);
  const chats = new Map([
    ['made-here', { id: 'made-here', companyId: 'solo:o', type: 'bot', metadata: { botId: 'admin-bot', teamWorkspace: team, conversationMode: 'fresh' } }],
    ['solo-chat', { id: 'solo-chat', companyId: 'solo:o', type: 'bot', metadata: { botId: 'admin-bot' } }],
    ['archived', { id: 'archived', companyId: 'solo:o', type: 'bot', archivedAt: '2026-11-17', metadata: { botId: 'admin-bot' } }],
    ['other-bot', { id: 'other-bot', companyId: 'solo:o', type: 'bot', metadata: { botId: 'gtm' } }],
  ]);
  h.context.nativeConversationRepository = { getConversation: ({ id }) => chats.get(id) || null };
  const bot = { id: 'admin-bot', owner: 'o', workspaceId: 'solo' };
  const at = (id, extra = {}) => ({ deliveryConversationId: id, deliveryCompanyId: 'solo:o', ...extra });
  assert.equal(h.context.automationChatNow(bot, at('made-here', { teamWorkspace: team })).id, 'made-here', 'a "New conversation" chat keeps its automation');
  assert.equal(h.context.automationOriginChat(bot, at('made-here')), null, 'not when the chat is in another workspace');
  assert.equal(h.context.automationOriginChat(bot, at('solo-chat')).id, 'solo-chat');
  assert.equal(h.context.automationOriginChat(bot, at('archived')), null, 'an archived chat falls back');
  assert.equal(h.context.automationOriginChat(bot, at('other-bot')), null, 'only this bot\'s chats');
  assert.equal(h.context.automationOriginChat(bot, at('gone')), null, 'a deleted chat falls back');
  const before = { ...bot, automations: [{ id: 'w', ...at('made-here', { teamWorkspace: team }) }] };
  const edited = { ...bot, automations: [{ id: 'w', deliveryConversationId: 'elsewhere' }] };
  h.context.stampAutomationWorkspaces(edited, before, { headers: {}, query: {} });
  assert.equal(edited.automations[0].deliveryConversationId, 'made-here', 'an edit cannot move where it posts');
});

test('browser actor route distinguishes authorized Mia and bot sessions from unresolved or denied sessions', () => {
  const h = route();
  h.sessions.set('mia-session', { companyId: 'company', conversationId: 'mia-private', ownsConversation: true, browserActiveUntil: Date.now() + 60_000 });
  h.sessions.set('bot-session', { companyId: 'company', conversationId: 'bot-private', botId: 'bot-a', agentName: 'A', browserActiveUntil: Date.now() + 60_000 });
  assert.deepEqual(h.invoke('mia-session'), { actor: { kind: 'mia', workspace: 'multiplayer_test' } });
  assert.deepEqual(h.invoke('bot-session'), { actor: { kind: 'bot', botId: 'bot-a', name: 'A', workspace: 'multiplayer_test', folders: [] } });
  assert.deepEqual(h.invoke('mia-session', 'stranger@example.test'), { actor: null, reason: 'conversation_unavailable' });
  assert.deepEqual(h.invoke('bot-session', 'stranger@example.test'), { actor: null, reason: 'conversation_unavailable' });
  const previous = h.calls.length;
  for (const session of ['', 'unknown', 'x'.repeat(201)]) assert.deepEqual(h.invoke(session), { actor: null, reason: 'unknown_session' });
  assert.equal(h.calls.length, previous, 'unknown identities never acquire a conversation principal');
  assert.equal(h.calls.length, 4, 'both Mia and bots require conversation access');
  h.sessions.get('mia-session').browserActiveUntil = 0;
  assert.deepEqual(h.invoke('mia-session'), { actor: null, reason: 'run_ended' }, 'finished runs cannot reuse an old session');
  h.sessions.get('bot-session').browserActiveUntil = Date.now() - 1;
  assert.deepEqual(h.invoke('bot-session'), { actor: null, reason: 'run_ended' }, 'expired runs cannot reuse an old session');
});

test('a team bot running on this computer may use the browser for the person running it, while it runs', () => {
  const h = route();
  h.shared.set('team-run', { owner: 'owner@example.test', botId: 'shared-reg1-v2', name: 'LinkedIn', workspace: 'hub_' + 'c'.repeat(32) });
  assert.deepEqual(h.invoke('team-run'), { actor: { kind: 'bot', botId: 'shared-reg1-v2', name: 'LinkedIn', workspace: 'hub_' + 'c'.repeat(32), folders: [] } });
  assert.deepEqual(h.invoke('team-run', 'stranger@example.test'), { actor: null, reason: 'not_your_run' });
  h.shared.delete('team-run');
  assert.deepEqual(h.invoke('team-run'), { actor: null, reason: 'unknown_session' });
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const turn = source.slice(source.indexOf('async function runSharedBotTurn('), source.indexOf('function nativeConversationPrincipal('));
  assert.match(turn, /sharedBotRunSessions\.set\(id, \{ owner: String\(owner \|\| ''\)\.trim\(\)\.toLowerCase\(\)[^}]*workspace: `hub_\$\{String\(channel\.teamId \|\| ''\)\.toLowerCase\(\)\}`,[^}]*folders: \[teamFolder, teamWorkFolder\]\.filter\(Boolean\) \}\);/, 'a company run is that company\'s');
  assert.match(turn, /runSessions\.forEach\(\(id\) => sharedBotRunSessions\.delete\(id\)\);/);
  assert.match(turn, /if \(!command \|\| !runSessions\.some\(\(id\) => hubCommandSessions\.has\(id\)\)\) cleanupRun\(\);/,
    'a live company goal keeps its browser actor until its monitor stops it');
  const inference = readFileSync(new URL('./inference.js', import.meta.url), 'utf8');
  assert.match(inference, /onSession: typeof options\.onSession === 'function' \? options\.onSession : null,/);
});

test('a bot asked in a channel works in the same tab group as in its own chat with the person', () => {
  const h = route();
  const workspace = 'hub_' + 'c'.repeat(32);
  h.sessions.set('own-chat', { companyId: 'company', conversationId: 'team-chat', botId: 'marketing', agentName: 'Marketing Bot',
    agent: { id: 'marketing' }, browserActiveUntil: Date.now() + 60_000 });
  const sharedBot = { id: 'shared-reg1-v3', name: 'Marketing Bot' };
  h.shared.set('channel-run', { owner: 'owner@example.test', botId: h.context.browserBotId(sharedBot, 'marketing'), name: sharedBot.name, workspace });
  const own = h.invoke('own-chat').actor, channel = h.invoke('channel-run').actor;
  assert.equal(channel.botId, 'marketing', 'the person\'s copy of the bot, not the company\'s versioned id');
  assert.equal(channel.botId, own.botId, 'one bot, one tab group');
  assert.deepEqual(Object.keys(channel).sort(), Object.keys(own).sort(), 'both paths build the same identity');
  assert.equal(h.context.browserBotId(sharedBot, null), 'shared-reg1-v3', 'without a copy here it keeps the company id');
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const turn = source.slice(source.indexOf('async function runSharedBotTurn('), source.indexOf('function nativeConversationPrincipal('));
  assert.match(turn, /sharedBotRunSessions\.set\(id, \{[^}]*botId: browserBotId\(sharedBot, asker && asker\.localBotId\),/);
});

test('a bot identity carries only the absolute folders its run works in; Mia carries none', () => {
  const h = route();
  h.sessions.set('mia-run', { companyId: 'company', conversationId: 'mia-private', ownsConversation: true, folders: ['/data/mia'], browserActiveUntil: Date.now() + 60_000 });
  h.sessions.set('bot-run', { companyId: 'company', conversationId: 'bot-private', botId: 'bot-a', agentName: 'A',
    folders: ['/data/mia/bots/A', '/data/work/../work/A', 'relative/folder', 42], browserActiveUntil: Date.now() + 60_000 });
  h.shared.set('team-run', { owner: 'owner@example.test', botId: 'shared-1', name: 'T', workspace: 'hub_' + 'c'.repeat(32), folders: ['/data/mia/companies/c/T'] });
  assert.equal(h.invoke('mia-run').actor.folders, undefined, 'Mia is not limited to a bot folder list');
  assert.deepEqual(h.invoke('bot-run').actor.folders, ['/data/mia/bots/A', '/data/work/A']);
  assert.deepEqual(h.invoke('team-run').actor.folders, ['/data/mia/companies/c/T']);
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  assert.match(source, /botId: agent\.id,[\s\S]{0,300}folders: \[artifactWorkspace, botWorkFolder\]\.filter\(Boolean\),/, 'a Solo bot run records its Mia folder and working folder');
});

test('every browser identity says which workspace its run belongs to', () => {
  const h = route();
  h.sessions.set('solo-bot', { companyId: 'solo:owner@example.test', conversationId: 'linkedin-chat', botId: 'linkedin', agentName: 'LinkedIn', browserActiveUntil: Date.now() + 60_000 });
  h.sessions.set('solo-mia', { companyId: 'solo:owner@example.test', conversationId: 'mia-chat', ownsConversation: true, browserActiveUntil: Date.now() + 60_000 });
  h.sessions.set('team-bot-chat', { companyId: 'solo:owner@example.test', conversationId: 'team-chat', botId: 'linkedin', agentName: 'LinkedIn', browserActiveUntil: Date.now() + 60_000 });
  assert.equal(h.invoke('solo-bot').actor.workspace, 'solo', 'a Solo chat works only in Solo\'s browser');
  assert.equal(h.invoke('solo-mia').actor.workspace, 'solo');
  assert.equal(h.invoke('team-bot-chat').actor.workspace, 'hub_' + 'b'.repeat(32), 'a company My Bots chat belongs to its company');
});

test('browser authorization ends with its run, while an overlapping goal continuation remains usable', () => {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const start = source.indexOf('const BROWSER_RUN_LEASE_MS =');
  const end = source.indexOf('// Live Hermes session id -> a team bot', start);
  const context = { Date };
  vm.runInNewContext(source.slice(start, end), context);
  const target = {};
  context.activateBrowserRun(target, 'dispatch');
  assert.ok(target.browserActiveUntil > Date.now());
  context.activateBrowserRun(target, 'continuation');
  context.expireBrowserRun(target, 'dispatch');
  assert.ok(target.browserActiveUntil > Date.now(), 'continuation survives its initial dispatch ending');
  context.expireBrowserRun(target, 'continuation');
  assert.equal(target.browserActiveUntil, 0);
});

test('a later Mia goal card requires this live owner, session, company and conversation', () => {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const start = source.indexOf('function isActiveGatewayContinuation(');
  const end = source.indexOf('const BROWSER_RUN_LEASE_MS =', start);
  const sessions = new Map();
  const check = vm.runInNewContext(source.slice(start, end) + '\nisActiveGatewayContinuation', {
    Date, String, nativeGatewaySessionConversations: sessions,
  });
  const dispatch = { id: 'dispatch-1', companyId: 'company-a', conversationId: 'chat-a',
    metadata: { requestedBy: 'owner@example.test' } };
  const target = { dispatchId: dispatch.id, companyId: dispatch.companyId,
    conversationId: dispatch.conversationId, miaUserTurnOwner: 'owner@example.test',
    browserContinuationActive: true, browserActiveUntil: Date.now() + 60_000 };
  sessions.set('goal-session', target);
  assert.equal(check({ dispatch, sessionId: 'goal-session' }), true);
  assert.equal(check({ dispatch, sessionId: 'foreign-session' }), false);
  for (const field of ['dispatchId', 'companyId', 'conversationId', 'miaUserTurnOwner']) {
    const prior = target[field]; target[field] = 'foreign';
    assert.equal(check({ dispatch, sessionId: 'goal-session' }), false, field);
    target[field] = prior;
  }
  target.botId = 'bot'; assert.equal(check({ dispatch, sessionId: 'goal-session' }), false);
  delete target.botId;
  target.browserContinuationActive = false; assert.equal(check({ dispatch, sessionId: 'goal-session' }), false);
  target.browserContinuationActive = true;
  target.browserActiveUntil = 0; assert.equal(check({ dispatch, sessionId: 'goal-session' }), false);
});

test('Mia app actions also reject a completed or expired Hermes session', () => {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  resolveTurn(session, owner) {');
  const end = source.indexOf('  postCard(target, proposal)', start);
  const sessions = new Map();
  const context = { Date, String, nativeGatewaySessionConversations: sessions,
    nativeCompanyId: (kind, owner) => `local:${kind}:${owner}`, DEFAULT_WORKSPACE_ID: 'default',
    nativeConversationService: { getConversation: () => ({ id: 'chat', type: 'agent', createdBy: 'owner', metadata: {} }) } };
  const { resolveTurn } = vm.runInNewContext('({' + source.slice(start, end) + '})', context);
  const target = { companyId: 'local:solo:owner', conversationId: 'chat', browserActiveUntil: Date.now() + 60_000 };
  sessions.set('run', target);
  assert.equal(resolveTurn('run', 'owner').conversationId, 'chat');
  target.browserActiveUntil = 0;
  assert.equal(resolveTurn('run', 'owner'), null);
  target.browserActiveUntil = Date.now() - 1;
  assert.equal(resolveTurn('run', 'owner'), null);
});

// A company bot asked in a channel by the person at this computer: the
// approval gate follows their choice, and the card goes to the bot's own chat.
function sharedRunApprovals({ askBeforeDo = true, localBot = { id: 'b1', name: 'Helper', owner: 'owner@example.test' } } = {}) {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function sharedRunAskBeforeDo(');
  const code = source.slice(start, source.indexOf('// A browser bot asks in its own chat', start));
  const bound = [], cancelled = [];
  const context = { String, Error,
    askBeforeDoGate: { bindTurn: (session, options) => bound.push({ session, options }), cancelScope: (scope) => cancelled.push(scope) },
    currentInstructionSettings: () => ({ askBeforeDo }),
    db: { loadOne: (_conn, _table, id) => (localBot && id === localBot.id ? localBot : null) }, conn: {},
    sameOwner: (bot, owner) => bot.owner === owner,
    ensureNativeBotConversation: async (bot) => ({ id: 'chat-' + bot.id, companyId: 'solo' }),
    botChatApprovalPresenter: (bot, conversation) => ({ card: bot.id, in: conversation.id }) };
  vm.runInNewContext(code + '\nthis.run = sharedRunAskBeforeDo;', context);
  const channel = { teamId: 'c'.repeat(32), channelId: 'd'.repeat(32) };
  return { bound, cancelled, run: (asker) => context.run({ owner: 'owner@example.test', asker, channel, sharedBot: { id: 'shared-r-v1' } }) };
}

test('a channel bot asked by the person at this computer asks for their OK in its own chat', async () => {
  const h = sharedRunApprovals();
  const approvals = await h.run({ own: true, localBotId: 'b1' });
  approvals.bind({ sessionId: 's1' });
  const { options } = h.bound[0];
  assert.equal(options.enabled, true);
  assert.equal(options.requester, 'owner@example.test');
  assert.equal(options.conversationId, 'chat-b1');
  assert.deepEqual({ ...options.present }, { card: 'b1', in: 'chat-b1' });
  approvals.end();
  assert.deepEqual(h.cancelled, [options.scope]);
});

test('with ask-before-do off the channel bot just acts; with it on and no chat to ask in, it stays blocked', async () => {
  const off = sharedRunApprovals({ askBeforeDo: false, localBot: null });
  (await off.run({ own: true, localBotId: null })).bind({ sessionId: 's1' });
  assert.equal(off.bound[0].options.enabled, false);

  const nowhere = sharedRunApprovals({ localBot: null });
  assert.equal(await nowhere.run({ own: true, localBotId: null }), null);
  const notMine = sharedRunApprovals({ localBot: { id: 'b1', name: 'Helper', owner: 'someone@example.test' } });
  assert.equal(await notMine.run({ own: true, localBotId: 'b1' }), null);
});

test('only a run the person at this computer asked for gets their open page and tab pointer', () => {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const turn = source.slice(source.indexOf('async function runSharedBotTurn('), source.indexOf('function nativeConversationPrincipal('));
  assert.match(turn, /const ownBrowser = !!\(asker && asker\.own\) && !EFFECTIVE_RELEASE_PROFILE\.agentSearchOnly;/);
  assert.match(turn, /const approvals = ownBrowser \? await sharedRunAskBeforeDo\(/);
  assert.match(turn, /\.\.\.\(ownBrowser \? \[nativeBrowserContextNote\(\{ senderType: 'user', metadata: \{ browserContext: asker\.browserContext \} \}\), botBrowserTabsNote\(\)\] : \[\]\),/);
});

test('in a chat that is not her own, Mia uses the browser only for a turn the person at this computer wrote', () => {
  const h = route();
  h.sessions.set('yours', { companyId: 'company', conversationId: 'group-chat', ownsConversation: false,
    miaUserTurnOwner: 'owner@example.test', browserActiveUntil: Date.now() + 60_000 });
  h.sessions.set('teammates', { companyId: 'company', conversationId: 'group-chat', ownsConversation: false,
    miaUserTurnOwner: 'teammate@example.test', browserActiveUntil: Date.now() + 60_000 });
  h.sessions.set('no-person', { companyId: 'company', conversationId: 'group-chat', ownsConversation: false,
    miaUserTurnOwner: null, browserActiveUntil: Date.now() + 60_000 });
  assert.deepEqual(h.invoke('yours'), { actor: { kind: 'mia', workspace: 'multiplayer_test' } });
  assert.deepEqual(h.invoke('teammates'), { actor: null, reason: 'not_your_turn' }, 'a teammate\'s message never drives this person\'s browser');
  assert.deepEqual(h.invoke('no-person'), { actor: null, reason: 'not_your_turn' }, 'a turn no person wrote gets nothing outside her own chat');
});

test('Mia app tools work in any chat the person can read, for a turn they wrote', () => {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  resolveTurn(session, owner) {');
  const end = source.indexOf('  postCard(target, proposal)', start);
  const sessions = new Map();
  const context = { Date, String, nativeGatewaySessionConversations: sessions,
    nativeCompanyId: (kind, owner) => `local:${kind}:${owner}`, DEFAULT_WORKSPACE_ID: 'default',
    nativeConversationService: { getConversation: ({ principal }) => {
      if (principal.principalId === 'stranger') throw new Error('denied');
      return { id: 'group', type: 'group', createdBy: 'someone-else', metadata: {} };
    } } };
  const { resolveTurn } = vm.runInNewContext('({' + source.slice(start, end) + '})', context);
  const live = (extra) => ({ companyId: 'local:solo:owner', conversationId: 'group', browserActiveUntil: Date.now() + 60_000,
    browserDispatchActive: true, ...extra });
  sessions.set('yours', live({ miaUserTurnOwner: 'owner' }));
  sessions.set('teammates', live({ miaUserTurnOwner: 'teammate' }));
  sessions.set('bot', live({ miaUserTurnOwner: 'owner', botId: 'helper' }));
  const turn = resolveTurn('yours', 'owner');
  assert.equal(turn.conversationId, 'group');
  assert.equal(turn.miaUserTurn, true);
  assert.equal(resolveTurn('teammates', 'owner'), null, 'a teammate\'s turn is not this person\'s');
  assert.equal(resolveTurn('bot', 'owner'), null, 'bots never get Mia\'s app tools');
  assert.equal(resolveTurn('yours', 'stranger'), null, 'someone who cannot read the chat gets nothing');
});

test('Mia registers her session in any chat when a person wrote the turn; her own chat keeps one session, others one per person', () => {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  assert.match(source, /const personTurn = trigger\.senderType === 'user' && Boolean\(String\(trigger\.senderId \|\| ''\)\.trim\(\)\);/);
  assert.match(source, /activeGatewayRecord\);\n\s*if \(ownsGatewayConversation \|\| personTurn\) \{/);
  assert.match(source, /ownsConversation: ownsGatewayConversation,\n\s*miaUserTurnOwner: personTurn \? senderLabel : null,/);
  assert.match(source, /if \(keepsGatewaySession\) persistNativeHermesGatewaySession\(conversation, trigger\.id, session\.storedSessionId, gatewaySessionKey, miaSlot\);/);
  // Another chat keeps her session per person, never in the chat's own slot.
  assert.match(source, /const miaSlot = !ownsGatewayConversation && personTurn \? sharedSessionSlot\('gateway', senderLabel\) : null;/);
});

test('a card Mia posts in another chat can be approved only by the person who asked, while they can read that chat', () => {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  findCard(req, eventId, owner) {');
  const end = source.indexOf('  updateCard(', start);
  const event = { id: 'e1', conversationId: 'group', metadata: { miaAppProposal: { requestedBy: 'owner' } } };
  let readable = true;
  const context = { String, workspaceIdFromRequest: () => 'solo', nativeCompanyId: () => 'local:solo',
    nativeConversationRepository: { getEvent: () => event, getConversation: () => ({ id: 'group', type: 'group', createdBy: 'someone-else' }) },
    nativeConversationService: { getConversation: () => { if (!readable) throw new Error('denied'); return { id: 'group' }; } } };
  const { findCard } = vm.runInNewContext('({' + source.slice(start, end) + '})', context);
  assert.equal(findCard({}, 'e1', 'owner').conversationId, 'group');
  assert.equal(findCard({}, 'e1', 'teammate'), null, 'only the person who asked approves');
  readable = false;
  assert.equal(findCard({}, 'e1', 'owner'), null, 'someone who left the chat cannot approve from it');
});

test('personal display resolves only its linked owner and projects a minimal workspace roster', () => {
  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const { context, sessions } = route();
  const owner = 'owner@example.test';
  let listener, linked = true, reply;
  Object.assign(context, {
    MIAOS_LOCAL_PROFILE: true, MIAOS_CLERK_AUTH: true, MIAOS_NO_AUTH: false,
    DEFAULT_OWNER: owner, LOCAL_PROFILE_PRINCIPAL: owner, browserViewerToken: 'test',
    credentialEmail: () => owner, clerkAccountProfile: () => linked ? { subject: 'test' } : null,
    process: { connected: true, env: { MIA_FULL_BROWSER_DIR: 'test' },
      on: (_, fn) => { listener = fn; }, send: message => { reply = JSON.parse(JSON.stringify(message)); } },
    db: { getMeta: () => 'multiplayer_test', loadAll: () => [
      { id: 'bot-a', name: 'A', instructions: 'private' }, { id: 'bot-b', status: 'paused' }, { id: 'solo' },
    ] },
    botReachable: (bot, req) => req.userEmail === owner && req.headers['x-miaos-workspace'] === 'multiplayer_test' && bot.id !== 'solo',
  });
  vm.runInNewContext(source.slice(source.indexOf('function displayOwner()'), source.indexOf('const displayChats =')), context);
  const lookup = (op, session) => {
    listener({ type: 'display.lookup', id: 1, op, session, owner: 'other@example.test' });
    return reply.result;
  };
  assert.deepEqual(lookup('restore'), { key: 'multiplayer_test', bots: [{ id: 'bot-a', name: 'A' }] });
  const run = { companyId: 'team', conversationId: 'live', botId: 'bot-a', agentName: 'A', browserActiveUntil: Date.now() + 60000 };
  sessions.set('real-run', run);
  assert.equal(lookup('actor', 'real-run').actor.botId, 'bot-a');
  run.browserActiveUntil = 0;
  assert.equal(lookup('actor', 'real-run').reason, 'run_ended');
  assert.equal(lookup('actor', 'missing').actor, null);
  assert.equal(lookup('unrecognized'), null);
  linked = false;
  assert.equal(lookup('restore'), null);
  assert.equal(lookup('actor', 'real-run'), null);
});
