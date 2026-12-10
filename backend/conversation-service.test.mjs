import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { createConversationRepository } = require('./conversation-repository');
const { createConversationAuthorization } = require('./conversation-authorization');
const { createConversationDispatchService } = require('./conversation-dispatch');
const { createConversationRealtime } = require('./conversation-realtime');
const { createConversationService, canonicalBotConversationCandidates } = require('./conversation-service');

function fixture({ activeGatewayContinuation = null } = {}) {
  const db = new Database(':memory:');
  const repository = createConversationRepository(db);
  const authorization = createConversationAuthorization(repository);
  const realtime = createConversationRealtime(authorization);
  const service = createConversationService({ repository, authorization, realtime, activeGatewayContinuation });
  return { db, repository, authorization, realtime, service };
}

function owner() {
  return { companyId: 'company-a', principalId: 'owner@example.com', principalType: 'user' };
}

test('service creation atomically creates the owner and native event flow publishes after persistence', (t) => {
  const { db, repository, realtime, service } = fixture();
  t.after(() => db.close());
  const conversation = service.createConversation({
    companyId: 'company-a',
    principal: owner(),
    id: 'conv_service',
    type: 'agent',
    name: 'Mia',
  });
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: conversation.id,
    principalId: 'owner@example.com', principalType: 'user',
  }).role, 'owner');

  const seenAtPublish = [];
  realtime.connect({
    id: 'conn_service_owner',
    principal: owner(),
    send: (message) => seenAtPublish.push(repository.getEvent({ companyId: 'company-a', id: message.event.id })),
  });
  realtime.subscribe('conn_service_owner', conversation.id);
  const result = service.createEvent({
    companyId: 'company-a', conversationId: conversation.id, principal: owner(),
    content: { text: 'hello' }, clientIdempotencyKey: 'service-1',
  });
  assert.equal(result.event.senderId, 'owner@example.com');
  assert.equal(result.event.senderType, 'user');
  assert.equal(result.delivery.transport, 'published');
  assert.equal(seenAtPublish.length, 1);
  assert.equal(seenAtPublish[0].id, result.event.id);

  const retry = service.createEvent({
    companyId: 'company-a', conversationId: conversation.id, principal: owner(),
    senderId: 'attacker@example.com', senderType: 'agent',
    content: { text: 'hello' }, clientIdempotencyKey: 'service-1',
  });
  assert.equal(retry.idempotent, true);
  assert.equal(retry.event.id, result.event.id);
  assert.equal(seenAtPublish.length, 1);
});

test('service enforces native authorization for reads, writes, and member changes', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());
  const conversation = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'channel', name: 'Policy' });
  service.addMember({
    companyId: 'company-a', conversationId: conversation.id, principal: owner(),
    member: { principalId: 'viewer@example.com', principalType: 'user', role: 'viewer' },
  });
  assert.equal(service.listConversations({ companyId: 'company-a', principal: owner() }).length, 1);
  assert.throws(() => service.createEvent({
    companyId: 'company-a', conversationId: conversation.id,
    principal: { companyId: 'company-a', principalId: 'viewer@example.com', principalType: 'user' },
    content: { text: 'blocked' },
  }), /viewer cannot send/);
  assert.throws(() => service.addMember({
    companyId: 'company-a', conversationId: conversation.id,
    principal: { companyId: 'company-a', principalId: 'viewer@example.com', principalType: 'user' },
    member: { principalId: 'another@example.com', principalType: 'user' },
  }), /viewer cannot manage_members/);
  assert.equal(repository.listMembers({ companyId: 'company-a', conversationId: conversation.id, includeRemoved: false }).length, 2);
});

test('channel creation records explicit public/private visibility', (t) => {
  const { db, service } = fixture();
  t.after(() => db.close());
  const legacyCompatible = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'channel', name: 'Public work',
  });
  const privateChannel = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'channel', name: 'Private work',
    metadata: { visibility: 'private' },
  });
  assert.equal(legacyCompatible.metadata.visibility, 'public');
  assert.equal(privateChannel.metadata.visibility, 'private');
  assert.throws(() => service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'channel', name: 'Invalid work',
    metadata: { visibility: 'secret' },
  }), /channel visibility must be public or private/);
});

test('clients cannot seed another person\'s private shared agent session', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());
  assert.throws(() => service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'group', name: 'Forged session',
    metadata: { agentSessions: { 'gateway|attacker@example.com': { sessionId: 'other-session', profile: 'p' } } },
  }), /agentSessions is private runtime state/);
  const shared = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'group', name: 'Shared' });
  const trigger = repository.createEvent({ companyId: 'company-a', conversationId: shared.id,
    senderId: 'owner@example.com', senderType: 'user', content: { text: '@Mia hello' } }).event;
  repository.persistGatewaySessionIfEventLive({ companyId: 'company-a', conversationId: shared.id,
    eventId: trigger.id, sessionId: 'private-session', profile: 'p', slot: 'gateway|owner@example.com' });
  assert.equal(service.getConversation({ companyId: 'company-a', conversationId: shared.id, principal: owner() }).metadata.agentSessions,
    undefined, 'a member read does not reveal the private session ID');
  assert.equal(service.listConversations({ companyId: 'company-a', principal: owner() })[0].metadata.agentSessions, undefined);
});

test('service retains an event when realtime publication fails', (t) => {
  const { db, repository, authorization, service } = fixture();
  t.after(() => db.close());
  const conversation = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'channel', name: 'Failure' });
  const failingRealtime = { publish: () => { throw new Error('transport down'); } };
  const failingService = createConversationService({ repository, authorization, realtime: failingRealtime });
  const result = failingService.createEvent({
    companyId: 'company-a', conversationId: conversation.id, principal: owner(),
    content: { text: 'must remain durable' },
  });
  assert.equal(result.delivery.transport, 'reconnect_required');
  assert.equal(result.delivery.failed, 1);
  assert.equal(repository.getEvent({ companyId: 'company-a', id: result.event.id }).content.text, 'must remain durable');
});

test('service gateway creation is idempotent and reuses the legacy Mia record', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());

  const legacy = repository.createConversation({
    id: 'conv_legacy_service_mia', companyId: 'company-a', type: 'agent', name: 'Mia',
    createdBy: 'owner@example.com', createdAt: '2026-09-03T06:00:00.000Z', metadata: { source: 'legacy' },
  });
  repository.addMember({
    companyId: 'company-a', conversationId: legacy.id, principalId: 'gateway',
    principalType: 'agent', role: 'agent', state: 'active', joinedAt: '2026-09-03T06:00:01.000Z',
  });

  const request = {
    companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia',
    metadata: { agentId: 'gateway', departments: [], source: 'native-ui' },
  };
  const first = service.createConversation(request);
  const second = service.createConversation(request);
  const alternate = service.createConversation({
    ...request,
    name: 'Another Mia',
    metadata: { agentId: 'not-gateway', source: 'untrusted-client' },
  });
  const otherOwner = service.createConversation({
    ...request,
    principal: { companyId: 'company-a', principalId: 'other@example.com', principalType: 'user' },
  });
  assert.equal(first.id, legacy.id);
  assert.equal(second.id, legacy.id);
  assert.equal(alternate.id, legacy.id);
  assert.equal(alternate.name, 'Mia');
  assert.equal(alternate.metadata.agentId, 'gateway');
  assert.notEqual(otherOwner.id, legacy.id);
  assert.equal(repository.listGatewayConversations({ companyId: 'company-a', createdBy: 'owner@example.com' }).length, 1);
  assert.equal(repository.listGatewayConversations({ companyId: 'company-a', createdBy: 'other@example.com' }).length, 1);
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: legacy.id,
    principalId: 'owner@example.com', principalType: 'user',
  }).state, 'active');
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: legacy.id,
    principalId: 'gateway', principalType: 'agent',
  }).state, 'active');
});

test('service bot creation is idempotent for one owner and bot identity', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());

  const request = {
    companyId: 'company-a', principal: owner(), type: 'bot', name: 'SuperBot',
    metadata: { botId: 'bot-28', source: 'native-bot-provisioning' },
  };
  const first = service.createConversation(request);
  const second = service.createConversation({
    ...request,
    metadata: { botId: 'bot-28', source: 'native-ui' },
  });

  assert.equal(second.id, first.id);
  assert.equal(second.metadata.botId, 'bot-28');
  assert.equal(repository.listConversations({ companyId: 'company-a' }).filter((conversation) =>
    conversation.type === 'bot' && conversation.metadata.botId === 'bot-28'
  ).length, 1);
});

test('fresh bot conversations preserve bot scope and membership without copying history', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());
  const source = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'bot', name: 'SuperBot',
    metadata: {
      botId: 'bot-28', departments: ['Research'], workspaceId: 'solo',
      hermesGatewaySessionId: 'must-not-copy', dispatchId: 'must-not-copy',
    },
  });
  service.addMember({
    companyId: 'company-a', conversationId: source.id, principal: owner(),
    member: { principalId: 'member@example.com', principalType: 'user', role: 'member', state: 'active' },
  });
  service.addMember({
    companyId: 'company-a', conversationId: source.id, principal: owner(),
    member: { principalId: 'invited@example.com', principalType: 'user', role: 'member', state: 'invited' },
  });
  service.createEvent({
    companyId: 'company-a', conversationId: source.id, principal: owner(),
    content: { text: 'original history' }, clientIdempotencyKey: 'original-event',
  });

  const first = service.createFreshBotConversation({ companyId: 'company-a', conversationId: source.id, principal: owner() });
  const second = service.createFreshBotConversation({ companyId: 'company-a', conversationId: source.id, principal: owner() });

  assert.notEqual(first.id, source.id);
  assert.notEqual(second.id, source.id);
  assert.notEqual(second.id, first.id);
  assert.equal(first.type, 'bot');
  assert.deepEqual(first.metadata, {
    botId: 'bot-28', departments: ['Research'], workspaceId: 'solo',
    conversationMode: 'fresh', source: 'native-ui-new-conversation',
  });
  assert.equal(repository.listEvents({ companyId: 'company-a', conversationId: source.id }).events.length, 1);
  assert.equal(repository.listEvents({ companyId: 'company-a', conversationId: first.id }).events.length, 0);
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: first.id,
    principalId: 'member@example.com', principalType: 'user',
  }).role, 'member');
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: first.id,
    principalId: 'bot-28', principalType: 'bot',
  }).role, 'bot');
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: first.id,
    principalId: 'invited@example.com', principalType: 'user',
  }), null, 'fresh creation must not promote invited members to active');
});

test('fresh bot creation enforces source authorization and bot-only scope', (t) => {
  const { db, service } = fixture();
  t.after(() => db.close());
  const bot = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'bot', name: 'SuperBot', metadata: { botId: 'bot-28' },
  });
  service.addMember({
    companyId: 'company-a', conversationId: bot.id, principal: owner(),
    member: { principalId: 'member@example.com', principalType: 'user', role: 'member' },
  });
  assert.throws(() => service.createFreshBotConversation({
    companyId: 'company-a', conversationId: bot.id,
    principal: { companyId: 'company-a', principalId: 'member@example.com', principalType: 'user' },
  }), /member cannot manage_members/);
  const channel = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'channel', name: 'Shared' });
  assert.throws(() => service.createFreshBotConversation({
    companyId: 'company-a', conversationId: channel.id, principal: owner(),
  }), /bot or Mia conversation is required/);
});

test('canonical bot recreation never adopts or merges fresh conversations', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());
  const request = {
    companyId: 'company-a', principal: owner(), type: 'bot', name: 'SuperBot', metadata: { botId: 'bot-28' },
  };
  const canonical = service.createConversation(request);
  const freshOne = service.createFreshBotConversation({ companyId: 'company-a', conversationId: canonical.id, principal: owner() });
  const freshTwo = service.createFreshBotConversation({ companyId: 'company-a', conversationId: canonical.id, principal: owner() });
  service.deleteConversation({ companyId: 'company-a', conversationId: canonical.id, principal: owner() });
  const replacement = service.createConversation(request);

  assert.notEqual(replacement.id, canonical.id);
  assert.notEqual(replacement.id, freshOne.id);
  assert.notEqual(replacement.id, freshTwo.id);
  const active = repository.listConversations({ companyId: 'company-a' }).filter((row) =>
    row.type === 'bot' && row.metadata.botId === 'bot-28'
  );
  const reconciliationCandidates = canonicalBotConversationCandidates(active);
  for (const duplicate of reconciliationCandidates.slice(1)) {
    repository.mergeConversations({ companyId: 'company-a', targetId: reconciliationCandidates[0].id, sourceId: duplicate.id });
  }
  const afterReconciliation = repository.listConversations({ companyId: 'company-a' }).filter((row) =>
    row.type === 'bot' && row.metadata.botId === 'bot-28'
  );
  assert.deepEqual(afterReconciliation.map((row) => row.id).sort(), [freshOne.id, freshTwo.id, replacement.id].sort());
  assert.deepEqual(canonicalBotConversationCandidates(afterReconciliation).map((row) => row.id), [replacement.id]);
});

test('a bot keeps one main chat in Solo and a separate main chat per team workspace', (t) => {
  const { db, service } = fixture();
  t.after(() => db.close());
  const teamA = 'hub_' + 'a'.repeat(32), teamB = 'hub_' + 'b'.repeat(32);
  const open = (metadata) => service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'bot', name: 'SuperBot', metadata: { botId: 'bot-9', ...metadata },
  });
  const solo = open({});
  const inA = open({ teamWorkspace: teamA });
  const inB = open({ teamWorkspace: teamB });
  assert.equal(new Set([solo.id, inA.id, inB.id]).size, 3);
  assert.equal(open({}).id, solo.id);
  assert.equal(open({ teamWorkspace: teamA }).id, inA.id);
  assert.equal(inA.metadata.teamWorkspace, teamA);
  assert.deepEqual(canonicalBotConversationCandidates([solo, inA, inB]).map((row) => row.id), [solo.id]);

  const fresh = service.createFreshBotConversation({ companyId: 'company-a', conversationId: inA.id, principal: owner() });
  assert.equal(fresh.metadata.teamWorkspace, teamA);
  assert.equal(fresh.metadata.conversationMode, 'fresh');
  assert.equal(open({ teamWorkspace: teamA }).id, inA.id);
  assert.equal(fresh.metadata.source, 'native-ui-new-conversation');

  // A company's My Bots chat keeps its mark in a new conversation, so the
  // person's own bot still answers there.
  const myBots = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'bot', name: 'OtherBot',
    metadata: { botId: 'bot-10', teamWorkspace: teamA, source: 'team-bot-chat' },
  });
  const freshMyBots = service.createFreshBotConversation({ companyId: 'company-a', conversationId: myBots.id, principal: owner() });
  assert.equal(freshMyBots.metadata.source, 'team-bot-chat');
  assert.equal(freshMyBots.metadata.conversationMode, 'fresh');

  for (const teamWorkspace of ['hub_short', 'solo', 42]) {
    assert.throws(() => open({ teamWorkspace }), /teamWorkspace must name a company workspace/);
  }
  assert.throws(() => service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'channel', name: 'x', metadata: { teamWorkspace: teamA },
  }), /teamWorkspace must name a company workspace/);
});

test('Mia can start separate fresh conversations without losing or merging the canonical chat', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());
  const mia = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia', metadata: { agentId: 'gateway', workspaceId: 'solo' },
  });
  service.createEvent({
    companyId: 'company-a', conversationId: mia.id, principal: owner(),
    content: { text: 'older Mia history' }, clientIdempotencyKey: 'mia-history',
  });
  const first = service.createFreshBotConversation({ companyId: 'company-a', conversationId: mia.id, principal: owner() });
  const second = service.createFreshBotConversation({ companyId: 'company-a', conversationId: first.id, principal: owner() });

  assert.notEqual(first.id, mia.id);
  assert.notEqual(second.id, first.id);
  assert.equal(first.type, 'agent');
  assert.equal(first.name, 'Mia');
  assert.deepEqual(first.metadata, {
    agentId: 'gateway', workspaceId: 'solo', conversationMode: 'fresh', source: 'native-ui-new-conversation',
  });
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: first.id, principalId: 'gateway', principalType: 'agent',
  }).state, 'active');
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: first.id, principalId: 'owner@example.com', principalType: 'user',
  }).role, 'owner');
  assert.equal(repository.listEvents({ companyId: 'company-a', conversationId: mia.id }).events.length, 1);
  assert.equal(repository.listEvents({ companyId: 'company-a', conversationId: first.id }).events.length, 0);

  // The canonical lookups (boot merge, onboarding, private Mia) only ever see
  // the original chat, so the new ones are never merged into it.
  assert.deepEqual(
    repository.listGatewayConversations({ companyId: 'company-a', createdBy: 'owner@example.com' }).map((row) => row.id),
    [mia.id]
  );
  const again = repository.getOrCreateGatewayConversation({ companyId: 'company-a', createdBy: 'owner@example.com' });
  assert.equal(again.conversation ? again.conversation.id : again.id, mia.id);

  // A new chat can take a message and route it to Mia.
  const sent = service.createEvent({
    companyId: 'company-a', conversationId: first.id, principal: owner(),
    content: { text: 'fresh start' }, clientIdempotencyKey: 'mia-fresh',
  });
  assert.equal(sent.event.conversationId, first.id);
});

test('the canonical Mia index is migrated so fresh Mia chats are allowed', () => {
  const db = new Database(':memory:');
  createConversationRepository(db);
  db.exec('DROP INDEX conversations_gateway_canonical_owner');
  db.exec(`CREATE UNIQUE INDEX conversations_gateway_canonical_owner
    ON conversations (company_id, created_by)
    WHERE type = 'agent' AND deleted_at IS NULL AND json_extract(metadata, '$.agentId') = 'gateway'`);
  const repository = createConversationRepository(db);
  const authorization = createConversationAuthorization(repository);
  const service = createConversationService({ repository, authorization, realtime: createConversationRealtime(authorization) });
  const mia = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia', metadata: { agentId: 'gateway' },
  });
  const fresh = service.createFreshBotConversation({ companyId: 'company-a', conversationId: mia.id, principal: owner() });
  assert.notEqual(fresh.id, mia.id);
  assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'conversations_gateway_canonical_owner'").get().sql, /conversationMode/);
  assert.throws(() => repository.createConversation({
    companyId: 'company-a', type: 'agent', name: 'Mia', createdBy: 'owner@example.com', metadata: { agentId: 'gateway' },
  }), /UNIQUE/);
  db.close();
});

test('private agent conversations contain exactly their owner and bound agent', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());

  const channel = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'channel', name: 'Shared work',
  });
  assert.throws(() => service.addMember({
    companyId: 'company-a', conversationId: channel.id, principal: owner(),
    member: { principalId: 'gateway', principalType: 'agent', role: 'agent' },
  }), /private agents cannot be added to shared conversations/);

  const mia = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia',
  });
  assert.throws(() => service.addMember({
    companyId: 'company-a', conversationId: mia.id, principal: owner(),
    member: { principalId: 'teammate@example.com', principalType: 'user', role: 'member' },
  }), /private agent conversations cannot add another user/);
  assert.throws(() => service.addMember({
    companyId: 'company-a', conversationId: mia.id, principal: owner(),
    member: { principalId: 'bot-research', principalType: 'bot', role: 'bot' },
  }), /only their owner and bound agent/);
  assert.throws(() => service.addMember({
    companyId: 'company-a', conversationId: mia.id, principal: owner(),
    member: { principalId: 'another-agent', principalType: 'agent', role: 'agent' },
  }), /private agents cannot be added to shared conversations|only their owner and bound agent/);
});

test('private agent history excludes legacy bot deliveries without deleting them', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());
  const mia = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia',
  });
  repository.createEvent({
    companyId: 'company-a', conversationId: mia.id,
    senderId: 'bot-research', senderType: 'bot', type: 'bot_message',
    content: { text: 'wrong conversation' },
  });
  service.createEvent({
    companyId: 'company-a', conversationId: mia.id, principal: owner(),
    content: { text: 'private message' },
  });

  const visible = service.listEvents({
    companyId: 'company-a', conversationId: mia.id, principal: owner(), latest: true,
  });
  assert.deepEqual(visible.events.map((event) => event.content.text), ['private message']);
  assert.equal(repository.listEvents({ companyId: 'company-a', conversationId: mia.id }).events.length, 2);
});

test('a caller-scoped private Mia can route in a shared room without becoming a member', (t) => {
  const { db, repository, authorization } = fixture();
  t.after(() => db.close());
  let planned = null;
  const service = createConversationService({
    repository,
    authorization,
    dispatch: {
      planAndEnqueue(args) {
        planned = args;
        return { dispatches: [], idempotent: false };
      },
    },
    resolveParticipants({ event }) {
      return [{ id: 'gateway', name: 'Mia', manager: true, principalType: 'agent', private: true, owner: event.senderId }];
    },
  });
  const channel = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'channel', name: 'Shared work' });
  service.createEvent({
    companyId: 'company-a', conversationId: channel.id, principal: owner(),
    content: { text: '@Mia help here' },
  });

  assert.equal(planned.participants[0].id, 'gateway');
  assert.equal(planned.metadata.requestedBy, 'owner@example.com');
  assert.equal(repository.listMembers({ companyId: 'company-a', conversationId: channel.id, includeRemoved: false })
    .some((member) => member.principalType === 'agent'), false);
});

test('a claimed owner-scoped dispatch can persist a private Mia reply in a shared room', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const repository = createConversationRepository(db);
  const authorization = createConversationAuthorization(repository);
  const dispatch = createConversationDispatchService({ repository });
  const service = createConversationService({
    repository,
    authorization,
    dispatch,
    resolveParticipants({ event }) {
      const mia = repository.listGatewayConversations({
        companyId: 'company-a',
        createdBy: event.senderId,
      })[0];
      return mia ? [{ id: 'gateway', name: 'Mia', manager: true, principalType: 'agent', private: true }] : [];
    },
  });
  service.createConversation({ companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia' });
  const channel = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'channel', name: 'Shared work' });
  const sent = service.createEvent({
    companyId: 'company-a', conversationId: channel.id, principal: owner(),
    content: { text: '@Mia help here' },
  });
  const queued = sent.dispatch.dispatches[0];
  repository.claimDispatch({ companyId: 'company-a', id: queued.id, claimToken: 'owner-claim' });

  const reply = service.createInvokedAgentEvent({
    companyId: 'company-a',
    dispatchId: queued.id,
    type: 'agent_message',
    content: { text: 'Owner-scoped answer' },
    clientIdempotencyKey: `reply-${queued.id}`,
  });
  assert.equal(reply.event.senderId, 'gateway');
  assert.equal(reply.event.senderType, 'agent');
  assert.equal(reply.event.conversationId, channel.id);
  assert.equal(repository.listMembers({ companyId: 'company-a', conversationId: channel.id, includeRemoved: false })
    .some((member) => member.principalType === 'agent'), false);
});

test('a Mia automation card posts in another chat only through its live owner dispatch', (t) => {
  let continuationActive = false;
  const { db, repository, service } = fixture({
    activeGatewayContinuation: ({ dispatch, sessionId }) => continuationActive
      && dispatch.status === 'completed' && sessionId === 'mia-goal-session',
  });
  t.after(() => db.close());
  service.createConversation({ companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia' });
  const chat = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'group', name: 'Release QA' });
  const trigger = service.createEvent({ companyId: 'company-a', conversationId: chat.id,
    principal: owner(), content: { text: '@Mia create an automation' } }).event;
  const queued = repository.enqueueDispatch({ companyId: 'company-a', conversationId: chat.id,
    eventId: trigger.id, targetType: 'gateway', targetId: 'gateway',
    metadata: { requestedBy: 'owner@example.com' } }).dispatch;
  repository.claimDispatch({ companyId: 'company-a', id: queued.id, claimToken: 'card-test' });

  const source = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const cardCode = source.slice(source.indexOf('  postCard(target, proposal) {'), source.indexOf('  findCard(req, eventId, owner) {'));
  let bumps = 0;
  const { postCard } = vm.runInNewContext('({' + cardCode + '})', {
    nativeConversationService: service, bumpVersion: () => { bumps++; },
  });
  const target = { companyId: 'company-a', conversationId: chat.id,
    dispatchId: queued.id, sessionId: 'mia-goal-session', ownsConversation: false };
  const cardId = postCard(target, { tool: 'automation_propose', summary: 'Review this automation', requestedBy: 'owner@example.com' });
  const card = repository.getEvent({ companyId: 'company-a', id: cardId });
  assert.equal(card.conversationId, chat.id);
  assert.equal(card.senderId, 'gateway');
  assert.equal(card.metadata.miaAppProposal.tool, 'automation_propose');
  assert.equal(bumps, 1);
  assert.equal(repository.listMembers({ companyId: 'company-a', conversationId: chat.id, includeRemoved: false })
    .some(member => member.principalId === 'gateway'), false);

  assert.throws(() => postCard({ ...target, conversationId: 'other-chat' }, { summary: 'blocked' }), /conversation does not match/);
  assert.throws(() => postCard({ ...target, dispatchId: 'missing' }, { summary: 'blocked' }), /claimed dispatch/);
  repository.completeDispatch({ companyId: 'company-a', id: queued.id, claimToken: 'card-test' });
  assert.throws(() => postCard(target, { summary: 'blocked' }), /claimed dispatch/);
  continuationActive = true;
  assert.throws(() => postCard({ ...target, sessionId: 'wrong-session' }, { summary: 'blocked' }), /claimed dispatch/);
  const continuedId = postCard(target, { tool: 'automation_propose', summary: 'Review a later goal action', requestedBy: 'owner@example.com' });
  assert.equal(repository.getEvent({ companyId: 'company-a', id: continuedId }).conversationId, chat.id);
  continuationActive = false;
  assert.throws(() => postCard(target, { summary: 'blocked' }), /claimed dispatch/);
});

test('private Mia shared-room replies fail closed for forged or unowned dispatches', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());
  service.createConversation({ companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia' });
  const channel = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'channel', name: 'Shared work' });
  service.addMember({
    companyId: 'company-a', conversationId: channel.id, principal: owner(),
    member: { principalId: 'dana@example.com', principalType: 'user', role: 'member' },
  });
  const dana = { companyId: 'company-a', principalId: 'dana@example.com', principalType: 'user' };
  const source = service.createEvent({
    companyId: 'company-a', conversationId: channel.id, principal: dana,
    content: { text: '@Mia use someone else\'s agent' },
  }).event;
  const forged = repository.enqueueDispatch({
    companyId: 'company-a', conversationId: channel.id, eventId: source.id,
    targetType: 'gateway', targetId: 'gateway', metadata: { requestedBy: 'owner@example.com' },
  }).dispatch;
  repository.claimDispatch({ companyId: 'company-a', id: forged.id, claimToken: 'forged-claim' });
  assert.throws(() => service.createInvokedAgentEvent({
    companyId: 'company-a', dispatchId: forged.id, type: 'agent_message', content: { text: 'blocked' },
  }), /owner does not match its source event/);

  const secondSource = service.createEvent({
    companyId: 'company-a', conversationId: channel.id, principal: dana,
    content: { text: '@Mia no private agent exists' },
  }).event;
  const unowned = repository.enqueueDispatch({
    companyId: 'company-a', conversationId: channel.id, eventId: secondSource.id,
    targetType: 'gateway', targetId: 'gateway', metadata: { requestedBy: 'dana@example.com' },
  }).dispatch;
  repository.claimDispatch({ companyId: 'company-a', id: unowned.id, claimToken: 'unowned-claim' });
  assert.throws(() => service.createInvokedAgentEvent({
    companyId: 'company-a', dispatchId: unowned.id, type: 'agent_message', content: { text: 'blocked' },
  }), /active owner-bound private agent is required/);
});

test("a system line the app posts as the owner in Mia's chat starts her turn once", (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const repository = createConversationRepository(db);
  const authorization = createConversationAuthorization(repository);
  const dispatch = createConversationDispatchService({ repository });
  const service = createConversationService({
    repository,
    authorization,
    dispatch,
    resolveParticipants: () => [{ id: 'gateway', name: 'Mia', manager: true, principalType: 'agent', private: true }],
  });
  const mia = service.createConversation({ companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia', metadata: { agentId: 'gateway' } });
  const note = {
    companyId: 'company-a', conversationId: mia.id, principal: owner(), type: 'system',
    content: { text: 'Note from the Mia app, not typed by the person: they accepted your card.' },
    clientIdempotencyKey: 'mia-app-answer-card-1', metadata: { miaAppNote: { line: 'Mia was told.', cards: ['card-1'] } },
  };
  const sent = service.createEvent(note);
  assert.equal(sent.event.type, 'system');
  assert.equal(sent.dispatch.dispatches.length, 1);
  assert.equal(sent.dispatch.dispatches[0].targetType, 'gateway');
  // The same note again (a retry) is the same event and queues nothing new.
  const again = service.createEvent(note);
  assert.equal(again.idempotent, true);
  assert.equal(again.event.id, sent.event.id);
  assert.equal(again.dispatch.idempotent, true);
});

test('the AI mode chat is the person\'s own, one per place, kept and listed with their chats', (t) => {
  const { db, repository, service } = fixture();
  t.after(() => db.close());
  const mia = service.createConversation({
    companyId: 'company-a', principal: owner(), type: 'agent', name: 'Mia', metadata: { agentId: 'gateway' },
  });
  const team = 'hub_' + 'a'.repeat(32);
  const inCompany = service.openAiModeConversation({ companyId: 'company-a', principal: owner(), teamWorkspace: team });
  assert.equal(inCompany.metadata.teamWorkspace, team, 'opened in a company it belongs to that company');
  const first = service.openAiModeConversation({ companyId: 'company-a', principal: owner() });
  const second = service.openAiModeConversation({ companyId: 'company-a', principal: owner() });

  assert.equal(first.type, 'agent');
  assert.equal(first.name, 'Flow mode');
  assert.equal(first.metadata.teamWorkspace, undefined, 'opened in Solo it belongs to no company');
  assert.equal(first.metadata.source, 'ai-mode');
  assert.equal(first.metadata.agentId, 'gateway');
  assert.equal(first.metadata.conversationMode, 'fresh', 'it never stands in for the main chat with Mia');
  assert.notEqual(first.id, mia.id);
  assert.notEqual(first.id, inCompany.id, 'Solo and a company each have their own');
  assert.equal(second.id, first.id, 'coming back finds the same chat');
  assert.equal(service.openAiModeConversation({ companyId: 'company-a', principal: owner(), teamWorkspace: team }).id, inCompany.id);
  assert.equal(repository.getMember({
    companyId: 'company-a', conversationId: first.id, principalId: 'gateway', principalType: 'agent',
  }).role, 'agent');
  assert.deepEqual(
    service.listConversations({ companyId: 'company-a', principal: owner() }).map((row) => row.id).sort(),
    [mia.id, inCompany.id, first.id].sort(),
    'the AI mode chats show in the person\'s list',
  );
  assert.equal(repository.getConversation({ companyId: 'company-a', id: first.id, includeDeleted: true }).deletedAt, null);
  const next = service.openAiModeConversation({ companyId: 'company-a', principal: owner(), fresh: true, createdAt: '2999-01-01T00:00:00.000Z' });
  assert.notEqual(next.id, first.id, 'a new chat is another chat');
  assert.equal(next.name, 'Flow mode');
  assert.equal(service.openAiModeConversation({ companyId: 'company-a', principal: owner() }).id, next.id, 'coming back opens the newest');
  assert.equal(repository.getConversation({ companyId: 'company-a', id: first.id }).deletedAt, null, 'the earlier one is kept');
  assert.equal(service.openAiModeConversation({ companyId: 'company-a', principal: owner(), teamWorkspace: team }).id, inCompany.id, 'a new chat in Solo leaves the company\'s alone');
  assert.throws(() => service.getConversation({
    companyId: 'company-a', conversationId: first.id,
    principal: { companyId: 'company-a', principalId: 'member@example.com', principalType: 'user' },
  }));
});
