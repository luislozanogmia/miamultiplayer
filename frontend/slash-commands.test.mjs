import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');

function load(context, name) {
  const start = source.indexOf(`  function ${name}(`);
  assert.ok(start >= 0, `${name} is available`);
  const end = source.indexOf('\n  function ', start + 1);
  vm.runInContext(source.slice(start, end < 0 ? undefined : end), context);
}

function constant(name) {
  const start = source.indexOf(`  var ${name} = `);
  assert.ok(start >= 0, `${name} is defined`);
  return source.slice(start, source.indexOf(';\n', start) + 2);
}

const conversations = [
  { id: 'mia', type: 'agent', metadata: { agentId: 'gateway' } },
  { id: 'bot', type: 'bot', metadata: { botId: 'bot-1' } },
  { id: 'dept', type: 'department', metadata: {} },
];

// The real composer command functions with stubbed surroundings.
function harness({ roomId = 'mia', kind = 'agent', messages = [], hub = false } = {}) {
  const sent = [];
  const toasts = [];
  let freshRequests = 0;
  const chip = { hidden: true, innerHTML: '' };
  const loopChip = { hidden: true, innerHTML: '' };
  const context = vm.createContext({
    hubWorkspace: () => false,
    inHubRoom: () => hub,
    teamBotRoom: () => false,
    Object,
    Promise,
    chatWs: { activeRoomId: roomId, activeKind: kind, activeLabel: 'Mia', configured: true, nativeConversations: conversations },
    isNativeMiaConversation: (conversation) => !!conversation && conversation.id === 'mia',
    chatRoomState: () => ({ messages }),
    el: (selector) => (selector === '#ccGoalChip' ? chip : selector === '#ccLoopChip' ? loopChip : null),
    els: () => [],
    esc: (value) => String(value),
    miaOnboardingChat: null,
    sendNativeConversationEvent: (text, threadRootId, attachment, sendRoomId, metadata) => {
      sent.push({ text, sendRoomId, metadata });
      return Promise.resolve({ status: 201 });
    },
    createFreshConversationForActiveBot: () => { freshRequests += 1; return Promise.resolve({ id: 'new' }); },
    showBenchToast: (message) => toasts.push(message),
    isMiaOrchestrator: () => false,
    openAskBeforeDoRequest: () => null,
  });
  vm.runInContext(constant('COMPOSER_SLASH_COMMANDS') + constant('HERMES_SLASH_COMMAND_NAMES'), context);
  for (const name of [
    'activeConversationRecord', 'ownAgentChat', 'composerSlashCommands', 'slashTriggerAt', 'composerHermesCommand',
    'sendActiveRoomMessage', 'roomGoalState', 'loopCadenceText', 'renderGoalChip', 'drawControlChip',
  ]) load(context, name);
  return { context, sent, toasts, chip, loopChip, freshRequests: () => freshRequests };
}

const names = (commands) => Array.from(commands, (command) => command.name);

test('Mia\'s chat and a bot\'s own chat offer every command; other chats the agent commands; company channels none', () => {
  assert.deepEqual(names(harness({ roomId: 'mia' }).context.composerSlashCommands()), ['goal', 'loop', 'compact', 'clear']);
  assert.deepEqual(names(harness({ roomId: 'bot' }).context.composerSlashCommands()), ['goal', 'loop', 'compact', 'clear']);
  assert.deepEqual(names(harness({ roomId: 'dept', kind: 'department' }).context.composerSlashCommands()), ['goal', 'loop', 'compact']);
  assert.deepEqual(names(harness({ roomId: 'dept', kind: 'department', hub: true }).context.composerSlashCommands()), []);
});

test('the menu opens for a leading "/" in an agent\'s own chat, and after tags anywhere', () => {
  const { context } = harness();
  const at = (value) => context.slashTriggerAt({ value, selectionStart: value.length });
  assert.equal(at('/').query, '');
  assert.equal(at('/Go').query, 'go');
  assert.equal(at('/goal fix'), null, 'closes once the argument starts');
  assert.equal(at('see /goal'), null, 'only at the start of the draft');
  assert.equal(at('@Writer /go').query, 'go');
  assert.equal(at('@Writer @Research Bot /').tags, '@Writer @Research Bot ');

  const shared = harness({ roomId: 'dept', kind: 'department' }).context;
  const sharedAt = (value) => shared.slashTriggerAt({ value, selectionStart: value.length });
  assert.equal(sharedAt('/go'), null, 'untagged, a command in a shared chat is only text');
  assert.equal(sharedAt('@Writer /go').query, 'go');
});

test('a tagged command is marked so each tagged agent runs it', async () => {
  const { context, sent } = harness({ roomId: 'dept', kind: 'department' });
  await context.sendActiveRoomMessage('@Writer @Research /goal draft the brief', null, null, 'dept');
  await context.sendActiveRoomMessage('ask @Writer /goal later', null, null, 'dept');
  assert.equal(sent[0].metadata.slashCommand, true);
  assert.equal(sent[1].metadata, undefined);
});

test('Hermes commands are marked; paths and look-alikes stay text', async () => {
  const { context, sent } = harness();
  await context.sendActiveRoomMessage('/goal make the tests pass', null, null, 'mia');
  await context.sendActiveRoomMessage('/compact', null, null, 'mia');
  await context.sendActiveRoomMessage('/Users/me/notes.txt is where it lives', null, null, 'mia');
  await context.sendActiveRoomMessage('/goalie', null, null, 'mia');
  await context.sendActiveRoomMessage('/loop 5m check the build', null, null, 'mia');
  assert.equal(sent[4].metadata.slashCommand, true);
  assert.equal(sent[0].metadata.slashCommand, true);
  assert.equal(sent[1].metadata.slashCommand, true);
  assert.equal(sent[2].metadata, undefined);
  assert.equal(sent[3].metadata, undefined);
});

test('/clear starts a new conversation and sends nothing', async () => {
  const mia = harness({ roomId: 'mia' });
  const result = await mia.context.sendActiveRoomMessage('/clear', null, null, 'mia');
  assert.equal(result.status, 200);
  assert.equal(mia.freshRequests(), 1);
  assert.equal(mia.sent.length, 0);

  const dept = harness({ roomId: 'dept', kind: 'department' });
  await dept.context.sendActiveRoomMessage('/clear', null, null, 'dept');
  assert.equal(dept.freshRequests(), 0);
  assert.equal(dept.sent.length, 0);
  assert.match(dept.toasts[0], /new conversation in Mia and bot chats/);
});

const withGoal = (goal, senderType = 'agent') => ({ nativeEvent: { senderType, metadata: { goal } } });

test('the goal chip follows the newest goal snapshot in the chat', () => {
  const active = harness({ messages: [withGoal({ title: 'Ship it', status: 'active', turns_used: 3, max_turns: 20 }), { nativeEvent: { metadata: {} } }] });
  active.context.renderGoalChip();
  assert.equal(active.chip.hidden, false);
  assert.match(active.chip.innerHTML, /Ship it/);
  assert.match(active.chip.innerHTML, /turn 3\/20/);
  assert.match(active.chip.innerHTML, /data-goal-action="pause"/);

  const paused = harness({ messages: [withGoal({ title: 'Ship it', status: 'paused', turns_used: 3, max_turns: 20 })] });
  paused.context.renderGoalChip();
  assert.match(paused.chip.innerHTML, /data-goal-action="resume"/);

  for (const ending of [null, { title: 'Ship it', status: 'done', turns_used: 4, max_turns: 20 }]) {
    const ended = harness({ messages: [withGoal({ title: 'Ship it', status: 'active' }), withGoal(ending)] });
    ended.context.renderGoalChip();
    assert.equal(ended.chip.hidden, true);
  }

  const fromBot = harness({ roomId: 'bot', messages: [withGoal({ title: 'Revise the report', status: 'active', turns_used: 1, max_turns: 20 }, 'bot')] });
  fromBot.context.renderGoalChip();
  assert.equal(fromBot.chip.hidden, false, 'a bot\'s goal shows in its chat');

  const spoofed = harness({ messages: [withGoal({ title: 'Not from Mia', status: 'active' }, 'user')] });
  spoofed.context.renderGoalChip();
  assert.equal(spoofed.chip.hidden, true, 'a user message cannot raise the chip');
});

const withLoop = (loop, senderType = 'agent') => ({ nativeEvent: { senderType, metadata: { loop } } });

test('the loop chip follows the newest loop snapshot, beside the goal chip', () => {
  const running = harness({ messages: [
    withGoal({ title: 'Ship it', status: 'active', turns_used: 1, max_turns: 20 }),
    withLoop({ prompt: 'check the build', status: 'active', mode: 'interval', interval_seconds: 5400, times: 4, ticks_fired: 1 }),
  ] });
  running.context.renderGoalChip();
  assert.equal(running.chip.hidden, false, 'the goal chip stays');
  assert.equal(running.loopChip.hidden, false);
  assert.match(running.loopChip.innerHTML, /check the build/);
  assert.match(running.loopChip.innerHTML, /every 1h 30m · run 1\/4/);
  assert.match(running.loopChip.innerHTML, /data-loop-action="pause"/);
  assert.match(running.loopChip.innerHTML, /data-loop-action="stop"/);

  const paused = harness({ messages: [withLoop({ prompt: 'watch the queue', status: 'paused', mode: 'self_paced' })] });
  paused.context.renderGoalChip();
  assert.match(paused.loopChip.innerHTML, /Loop paused/);
  assert.match(paused.loopChip.innerHTML, /at its own pace/);
  assert.match(paused.loopChip.innerHTML, /data-loop-action="resume"/);
  assert.equal(paused.chip.hidden, true, 'no goal, no goal chip');

  for (const ending of [null, { prompt: 'check the build', status: 'done' }]) {
    const ended = harness({ messages: [withLoop({ prompt: 'check the build', status: 'active' }), withLoop(ending)] });
    ended.context.renderGoalChip();
    assert.equal(ended.loopChip.hidden, true);
  }

  const spoofed = harness({ messages: [withLoop({ prompt: 'Not from Mia', status: 'active' }, 'user')] });
  spoofed.context.renderGoalChip();
  assert.equal(spoofed.loopChip.hidden, true, 'a user message cannot raise the chip');
});

test('the chip sits above the composer and the send path forwards command metadata', () => {
  assert.match(html, /id="ccGoalChip"[^>]*hidden[\s\S]*id="ccLoopChip"[^>]*hidden[\s\S]*id="chatMentionPopover"/);
  const send = source.slice(source.indexOf('  function sendNativeConversationEvent('), source.indexOf('  function sendActiveRoomMessage('));
  assert.match(send, /Object\.assign\(\{\}, chatModelMetadata \? \{chatModelSelection: chatModelMetadata\} : \{\}, browserPage \? \{browserContext: browserPage\} : \{\}, send\.extraMetadata \|\| \{\}\)/);
  assert.match(send, /soloSend: \{threadRootId: threadRootId \|\| null, preparedAttachment: preparedAttachment \|\| null, extraMetadata: extraMetadata \|\| null\}/);
});
