'use strict';

// The team's log, from Mia's side. On a Mia Platform team machine the trusted
// Board keeps one log of what happened in the team; anywhere else there is no
// log and nothing here does anything.
//
// What a person did by a request goes on the answer, in X-Mia-Activity: the
// front door takes it off and adds the person it signed in. What Mia did with
// no request behind it goes to a socket: the Board's broker for a member's own
// Mia, who can only add entries under that member, and _activity.sock beside
// the app links for the team's shared Mia. She has no sign-in of her own, so a
// name she gives there is a record only; nothing may be allowed because of it.
//
// Entries name things: an app, a bot, a recipient, a site. Never a key, a
// subject, a message's text or what was said in a chat.

const http = require('node:http');
const path = require('node:path');
const { actionLine } = require('./ask-before-do');

const HOUR_MS = 60 * 60 * 1000;
const TRIES = 3;
const HEADER_LIMIT = 8000;

function teamLog(env = process.env) {
  if (env.MIA_SHARED_TEAM === '1' && env.MIA_APP_LINKS) {
    return { shared: true, socketPath: path.join(env.MIA_APP_LINKS, '_activity.sock'), entries: '/entries', headers: {} };
  }
  if (env.MIA_BOARD_SOCKET && env.MIA_MEMBER_CREDENTIAL) {
    return { shared: false, socketPath: env.MIA_BOARD_SOCKET, entries: '/api/activity', headers: { Authorization: `Bearer ${env.MIA_MEMBER_CREDENTIAL}` } };
  }
  return null;
}

// The line a person saw, without the title or subject it may quote.
const unquoted = (line) => line.replace(/ ".*"/, '');

// What each request did: [method, path, entry(match, req, answer, was)]. An
// entry without `what` is not logged. `was` is what `look` found before it ran.
const name = (value, fallback) => (value && value.name) || fallback;
const WATCHED = ['name', 'status', 'model', 'instructions', 'automations', 'skills'];
const BOT_STATE = { draft: 'draft', running: 'on', watch: 'watching' };
function botChange(id, was, now) {
  if (!was || !now) return { what: 'Changed a bot', thing: name(was, id) };
  const changed = WATCHED.filter((field) => JSON.stringify(was[field] ?? null) !== JSON.stringify(now[field] ?? null));
  if (!changed.length) return {};
  const only = changed.length === 1 && ['name', 'status', 'model'].includes(changed[0]) ? changed[0] : null;
  const shown = (bot) => (only === 'status' ? BOT_STATE[bot.status] : bot[only]);
  return { what: `Changed a bot's ${changed.join(', ')}`, thing: now.name, ...(only ? { before: shown(was), after: shown(now) } : {}) };
}
const automationOf = (bot, id) => `${name(bot, 'Bot')}: ${name(((bot && bot.automations) || []).find((item) => item.id === id), 'automation')}`;
const proposalOf = (answer) => answer.event && answer.event.metadata && answer.event.metadata.automationProposal;
const ROUTES = [
  ['POST', /^\/api\/ask-before-do\/([^/]+)$/, 'approval', (id, req, answer, was) => ({ what: req.body.approved ? 'Said yes to Mia' : 'Said no to Mia', thing: was && unquoted(was) })],
  ['POST', /^\/api\/settings\/ask-before-do$/, 'approval', (id, req) => ({ what: req.body.enabled ? 'Turned asking before acting on' : 'Turned asking before acting off' })],
  ['POST', /^\/api\/conversations\/([^/]+)\/share$/, 'access', (id, req, answer) => ({ what: req.body.shared ? 'Shared a chat with the team' : 'Stopped sharing a chat with the team', thing: name(answer.conversation, id) })],
  ['POST', /^\/api\/keys$/, 'connection', (id, req, answer) => ({ what: 'Made a key for Mia', thing: answer.name })],
  ['DELETE', /^\/api\/keys\/([^/]+)$/, 'connection', () => ({ what: 'Removed a key for Mia' })],
  ['POST', /^\/api\/settings\/harness\/api-key$/, 'connection', (id, req) => ({ what: 'Stored an AI provider key', thing: req.body.provider })],
  ['POST', /^\/api\/settings\/harness\/auth\/start$/, 'connection', (id, req) => ({ what: 'Started signing in to an AI provider', thing: req.body.provider })],
  ['POST', /^\/api\/settings\/harness\/auth\/logout$/, 'connection', (id, req) => ({ what: 'Signed out of an AI provider', thing: req.body.provider })],
  ['POST', /^\/api\/connections\/google\/account\/start$/, 'connection', () => ({ what: 'Started connecting an account', thing: 'Google' })],
  ['POST', /^\/api\/connections\/google\/account\/disconnect$/, 'connection', () => ({ what: 'Disconnected an account', thing: 'Google' })],
  ['POST', /^\/api\/mcp-apps$/, 'connection', (id, req, answer) => ({ what: 'Added a connected app', thing: name(answer.app, req.body.name) })],
  ['POST', /^\/api\/mcp-apps\/([^/]+)\/sign-in$/, 'connection', (id, req, answer) => ({ what: 'Started signing in to a connected app', thing: name(answer.app, id) })],
  ['POST', /^\/api\/mcp-apps\/([^/]+)\/key$/, 'connection', (id, req, answer) => ({ what: 'Stored a connected app\'s key', thing: name(answer.app, id) })],
  ['POST', /^\/api\/mcp-apps\/([^/]+)\/oauth-client$/, 'connection', (id) => ({ what: 'Stored a connected app\'s sign-in settings', thing: id })],
  ['DELETE', /^\/api\/mcp-apps\/([^/]+)$/, 'connection', (id) => ({ what: 'Removed a connected app', thing: id })],
  ['POST', /^\/api\/bots$/, 'bot', (id, req, answer) => ({ what: 'Made a bot', thing: name(answer.bot, req.body.name) })],
  ['PUT', /^\/api\/bots\/([^/]+)$/, 'bot', (id, req, answer, was) => botChange(id, was, answer.bot)],
  ['DELETE', /^\/api\/bots\/([^/]+)$/, 'bot', (id, req, answer, was) => ({ what: 'Archived a bot', thing: name(was, id) })],
  ['POST', /^\/api\/bots\/archived\/([^/]+)\/restore$/, 'bot', (id, req, answer) => ({ what: 'Restored a bot', thing: name(answer.bot, id) })],
  ['POST', /^\/api\/bots\/([^/]+)\/automations\/([^/]+)\/run-now$/, 'bot', (id, req, answer, was, automation) => ({ what: 'Started a run by hand', thing: automationOf(was, automation) })],
  ['POST', /^\/api\/bots\/([^/]+)\/automations\/([^/]+)\/stop$/, 'bot', (id, req, answer, was, automation) => ({ what: 'Stopped a run', thing: automationOf(was, automation) })],
  ['PUT', /^\/api\/bots\/([^/]+)\/automations\/([^/]+)\/app-grant$/, 'bot', (id, req, answer, was, automation) => ({
    what: 'Chose the connected apps an automation may use', thing: automationOf(was, automation), after: [].concat(req.body.appIds || []).join(', ') || 'none' })],
  ['POST', /^\/api\/bots\/([^/]+)\/automation-proposals\/[^/]+$/, 'bot', (id, req, answer, was) => {
    const proposal = proposalOf(answer);
    const yes = req.body.decision === 'accept';
    return { what: `${yes ? 'Accepted' : 'Turned down'} a bot's ${proposal && proposal.action === 'resume' ? 'request to resume an automation' : 'automation'}`,
      thing: proposal ? `${name(was, id)}: ${name(proposal.automation, proposal.name || 'automation')}` : name(was, id) };
  }],
  ['POST', /^\/api\/bots\/([^/]+)\/instruction-proposals\/[^/]+$/, 'bot', (id, req, answer, was) => ({ what: 'Answered a bot\'s new instructions', thing: name(was, id) })],
];

// look.bot(id) and look.approval(id) read what a request is about, before it
// runs. connections() lists the connected apps as [{ server, name }].
function createTeamActivity({ log = teamLog(), look = {}, connections = () => [], retryMs = 1000 } = {}) {
  let sending = Promise.resolve();
  const turns = new Map(); // a session -> the turn it is answering

  const post = (where, body) => new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = http.request({ socketPath: log.socketPath, method: 'POST', path: where, timeout: 5000,
      headers: { ...log.headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) } }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode < 300 ? resolve() : reject(new Error(`answered ${res.statusCode}`))));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('did not answer')));
    req.on('error', reject);
    req.end(text);
  });
  // One at a time, so a turn's end never overtakes its start.
  const queue = (where, body) => {
    sending = sending.then(async () => {
      for (let left = TRIES; left; left -= 1) {
        try { return await post(where, body); } catch (error) {
          if (left === 1) console.error('team log: an entry was not kept:', error.message);
          else await new Promise((resolve) => setTimeout(resolve, retryMs));
        }
      }
    });
    return sending;
  };
  const send = (entry) => {
    if (!log) return;
    queue(log.entries, { entries: [{ at: new Date().toISOString(), ...entry }] });
  };
  // Who a session answers and through what. A scheduled run, a copy and a
  // turn that ended have nobody, and the entry then says so.
  const actorOf = (session) => {
    const turn = turns.get(session);
    return { via: session.startsWith('cron_') ? 'schedule' : turn && turn.bot ? 'bot' : 'mia',
      ...(turn ? { person: turn.person, ...(turn.bot ? { thing: turn.bot } : {}) } : {}) };
  };

  return {
    // Express middleware: puts what a listed request did on its answer.
    note(req, res, next) {
      const route = log && ROUTES.find(([method, where]) => method === req.method && where.test(req.path));
      if (!route) return next();
      const [, where, type, entryOf] = route;
      const [, id, part] = where.exec(req.path);
      const was = id && (type === 'approval' ? look.approval && look.approval(id) : type === 'bot' && look.bot ? look.bot(id) : null);
      const json = res.json;
      res.json = (answer) => {
        const entry = entryOf(id, { body: req.body || {} }, answer || {}, was, part);
        if (entry.what) {
          const header = Buffer.from(JSON.stringify([{ type, ...entry }])).toString('base64url');
          if (header.length <= HEADER_LIMIT) res.setHeader('X-Mia-Activity', header);
        }
        return json.call(res, answer);
      };
      return next();
    },
    send,
    // A turn begins: which member it answers, and the bot's name if it is one.
    startTurn({ sessionId, storedSessionId }, { person = null, bot = null } = {}) {
      if (!log) return;
      const ids = [...new Set([sessionId, storedSessionId].filter((id) => typeof id === 'string' && id))];
      const turn = { ids, person, bot };
      for (const id of ids) {
        turns.set(id, turn);
        if (log.shared) queue('/turn', { session: id, person });
      }
    },
    endTurn(sessionId) {
      const turn = turns.get(String(sessionId || ''));
      for (const id of turn ? turn.ids : []) {
        if (turns.get(id) !== turn) continue;
        turns.delete(id);
        if (log.shared) queue('/turn', { session: id, person: null });
      }
    },
    // A tool call that ran (the ask-before-do plugin reports it): a connected
    // app was used, once an hour each, and anything that left the team.
    ran({ sessionId, tool, category, summary, ok }) {
      const called = String(tool || '');
      const connector = /^mcp_+(.+)$/.exec(called);
      // A team app's own log has the change (see mcp-apps.js linkedApps).
      if (!log || (connector && connector[1].startsWith('t_'))) return;
      const actor = actorOf(String(sessionId || ''));
      if (connector) {
        const known = connections().find(({ server }) => connector[1].startsWith(`${server}_`));
        const thing = known ? known.name : connector[1].split('_')[0];
        send({ ...actor, type: 'connection', what: 'Used a connected app', thing, ok: true,
          key: `used ${actor.person || actor.via} ${thing} ${Math.floor(Date.now() / HOUR_MS)}` });
      }
      if (category === 'send' || category === 'publish' || (connector && category)) {
        send({ ...actor, type: 'sent', what: unquoted(actionLine(summary)), ok: ok === true });
      }
    },
    // What a bot did to its own automations, from what its reply is marked with.
    botActed(bot, metadata, person) {
      const { automationProposal: saved, automationControl: control, automationRun: run } = metadata || {};
      const act = (what, automation, ok = true) => send({ type: 'bot', via: 'bot', person, what, thing: `${bot.name}: ${automation}`, ok });
      if (saved && saved.appliedByBot) act(saved.action === 'create' ? 'Set up an automation' : 'Changed an automation', saved.automation.name);
      if (control) act({ stop: 'Stopped a run', pause: 'Paused an automation', resume: 'Resumed an automation' }[control.action], control.name, !['denied', 'failed', 'missing'].includes(control.status));
      if (run) act('Started a run', run.name, run.status === 'started');
    },
    idle: () => sending,
  };
}

module.exports = { createTeamActivity, teamLog };
