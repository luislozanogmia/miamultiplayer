import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { createConversationRepository } = require('./conversation-repository');
const { createConversationAuthorization } = require('./conversation-authorization');
const { createConversationRealtime } = require('./conversation-realtime');

function fixture() {
  const db = new Database(':memory:');
  const repository = createConversationRepository(db);
  const conversation = repository.createConversation({
    id: 'conv_realtime',
    companyId: 'company-a',
    type: 'channel',
    name: 'Realtime',
    createdBy: 'owner@example.com',
    owner: { principalId: 'owner@example.com', principalType: 'user' },
  });
  repository.addMember({
    companyId: 'company-a', conversationId: conversation.id,
    principalId: 'member@example.com', principalType: 'user', role: 'member',
  });
  const authorization = createConversationAuthorization(repository);
  const realtime = createConversationRealtime(authorization);
  return { db, repository, conversation, realtime };
}

test('realtime subscriptions authorize at subscribe and delivery time', (t) => {
  const { db, conversation, realtime, repository } = fixture();
  t.after(() => db.close());
  const ownerMessages = [];
  const memberMessages = [];
  const ownerConnection = realtime.connect({
    id: 'conn_owner',
    principal: { companyId: 'company-a', principalId: 'owner@example.com', principalType: 'user' },
    send: (message) => ownerMessages.push(message),
  });
  const memberConnection = realtime.connect({
    id: 'conn_member',
    principal: { companyId: 'company-a', principalId: 'member@example.com', principalType: 'user' },
    send: (message) => memberMessages.push(message),
  });
  assert.equal(realtime.subscribe(ownerConnection, conversation.id).subscribed, true);
  assert.equal(realtime.subscribe(memberConnection, conversation.id).subscribed, true);

  const first = repository.createEvent({
    companyId: 'company-a', conversationId: conversation.id,
    senderId: 'owner@example.com', senderType: 'user', content: { text: 'first' },
  }).event;
  assert.deepEqual(realtime.publish(first), { delivered: 2, failed: 0 });
  assert.equal(ownerMessages[0].type, 'conversation.event');
  assert.equal(memberMessages[0].event.id, first.id);

  repository.removeMember({
    companyId: 'company-a', conversationId: conversation.id,
    principalId: 'member@example.com', principalType: 'user',
  });
  const second = repository.createEvent({
    companyId: 'company-a', conversationId: conversation.id,
    senderId: 'owner@example.com', senderType: 'user', content: { text: 'second' },
  }).event;
  assert.deepEqual(realtime.publish(second), { delivered: 1, failed: 0 });
  assert.equal(ownerMessages.length, 2);
  assert.equal(memberMessages.length, 1);
});

test('realtime send failures are isolated from other subscribers', (t) => {
  const { db, conversation, realtime, repository } = fixture();
  t.after(() => db.close());
  realtime.connect({
    id: 'conn_bad',
    principal: { companyId: 'company-a', principalId: 'owner@example.com', principalType: 'user' },
    send: () => { throw new Error('socket closed'); },
  });
  const goodMessages = [];
  realtime.connect({
    id: 'conn_good',
    principal: { companyId: 'company-a', principalId: 'member@example.com', principalType: 'user' },
    send: (message) => goodMessages.push(message),
  });
  realtime.subscribe('conn_bad', conversation.id);
  realtime.subscribe('conn_good', conversation.id);
  const event = repository.createEvent({
    companyId: 'company-a', conversationId: conversation.id,
    senderId: 'owner@example.com', senderType: 'user', content: { text: 'durable' },
  }).event;
  assert.deepEqual(realtime.publish(event), { delivered: 1, failed: 1 });
  assert.equal(goodMessages[0].event.id, event.id);
  assert.equal(repository.getEvent({ companyId: 'company-a', id: event.id }).id, event.id);
});

test('unauthorized principals cannot subscribe', (t) => {
  const { db, conversation, realtime } = fixture();
  t.after(() => db.close());
  realtime.connect({
    id: 'conn_foreign',
    principal: { companyId: 'company-a', principalId: 'outsider@example.com', principalType: 'user' },
    send: () => {},
  });
  assert.throws(() => realtime.subscribe('conn_foreign', conversation.id), /active conversation membership is required/);
});

test('activity signals reach only authorized subscribers and are not events', (t) => {
  const { db, conversation, realtime } = fixture();
  t.after(() => db.close());
  const seen = [];
  const other = [];
  const owner = realtime.connect({
    id: 'conn_a', principal: { companyId: 'company-a', principalId: 'owner@example.com', principalType: 'user' },
    send: (message) => seen.push(message),
  });
  realtime.connect({
    id: 'conn_b', principal: { companyId: 'company-a', principalId: 'member@example.com', principalType: 'user' },
    send: (message) => other.push(message),
  });
  realtime.subscribe(owner, conversation.id);
  const activity = { dispatchId: 'd1', tool: 'read_file', paths: ['/a'] };
  assert.deepEqual(realtime.publishActivity(conversation.id, activity), { delivered: 1, failed: 0 });
  assert.deepEqual(seen, [{ type: 'conversation.activity', conversationId: conversation.id, activity }]);
  assert.deepEqual(other, []);
  assert.throws(() => realtime.publishActivity('', activity));
});

test('on the team\'s shared Mia a live connection gets only the chats its member may see', (t) => {
  const { db, conversation, realtime, repository } = fixture();
  t.after(() => db.close());
  const own = (visibility) => repository.updateConversation({
    companyId: 'company-a', id: conversation.id, metadata: { person: 'ana@team.test', visibility }, updatedAt: new Date().toISOString(),
  });
  own('private');
  const heard = { ana: [], bo: [] };
  for (const name of ['ana', 'bo']) {
    realtime.connect({
      id: name, principal: { companyId: 'company-a', principalId: 'owner@example.com', principalType: 'user', person: `${name}@team.test` },
      send: (message) => heard[name].push(message),
    });
  }
  realtime.subscribe('ana', conversation.id);
  assert.throws(() => realtime.subscribe('bo', conversation.id), /conversation not found/);
  const say = (text) => realtime.publish(repository.createEvent({
    companyId: 'company-a', conversationId: conversation.id, senderId: 'owner@example.com', senderType: 'user', content: { text },
  }).event);
  assert.deepEqual(say('private'), { delivered: 1, failed: 0 });

  own('public');
  realtime.subscribe('bo', conversation.id);
  assert.deepEqual(say('shared'), { delivered: 2, failed: 0 });
  own('private');
  assert.deepEqual(say('private again'), { delivered: 1, failed: 0 });
  assert.deepEqual(heard.bo.map((message) => message.event.content.text), ['shared']);
});
