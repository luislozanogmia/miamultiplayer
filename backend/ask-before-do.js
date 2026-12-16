'use strict';

// Ask-before-do: Mia's side of the gate in hermes-plugins/mia-ask-before-do.
// A risky tool call is blocked until the agent asks with request_approval and
// the user answers that request in the app. A yes unlocks that exact call once.
// A yes unlocks the call the gate saw, whatever the model says about it, and
// only the signed-in requester can answer, so the model cannot talk its way
// past this. The one line on the card is the model's own words. Scheduled runs
// have nobody to ask, so there a blocked action is skipped and reported as a
// "needs you" step, and the run carries on without waiting. A scheduled run
// follows its owner's setting: with ask-before-do off it is not gated at all,
// and with it on the run asks on a card in the bot's own chat and waits there
// like a chat turn; only a run with no such chat falls back to "needs you".

const http = require('node:http');
const crypto = require('node:crypto');

const MAX_BYTES = 64 * 1024;
const MAX_SESSIONS = 500;
const MAX_LINE = 200;
const ANSWER_WINDOW_MS = 5 * 60 * 1000;

function blockedMessage(summary, requestId) {
  return `BLOCKED by ask-before-do, nothing ran: ${summary}. To ask the user, call request_approval with request_id `
    + `"${requestId}" and what_happens, one plain sentence on what will happen. They answer Yes or No, and a yes unlocks this exact action once. `
    + 'Do not ask in text first and do not reach the same result another way.';
}

function scheduledRunMessage(summary) {
  return `BLOCKED by ask-before-do, nothing ran: ${summary}. Nobody is watching this scheduled run, so nothing can be approved and nothing waits. `
    + 'Do not try it another way. Call report_step with state "needs_you" and exactly what you wanted to do, '
    + 'then carry on with the steps that do not depend on it, and list it in your final report.';
}

// A copy of a bot (see bot-copy-turns.js) only reads, researches and drafts, with
// ask-before-do on or off. The one copy its bot marked writer asks like the bot.
function copyMessage(summary) {
  return `BLOCKED, nothing ran: ${summary}. A copy does not do this. Do not try it another way. `
    + 'Carry on with the rest of your part and say in your summary exactly what is still needed, so the bot can do it.';
}

function noUserMessage(summary) {
  return `BLOCKED by ask-before-do, nothing ran: ${summary}. Nobody can approve this here. Report it as waiting for the user.`;
}

// The actual operation, rather than the agent's proposed explanation, is the
// authority for the card. Never place command arguments or URL credentials in
// a concise card.
function actionLine(summary) {
  const raw = String(summary || 'this action');
  const browser = /^(?:Click |Close browser tab |Run page script |Browser )/.test(raw);
  if (!browser) {
    const folder = /^Use your files in ~\/[^\s/\\]{1,80} \(for the rest of this chat\)$/.exec(raw)?.[0];
    if (folder) return folder;
    const category = /^(Send a message|Run code|Run a script|Run saved browser steps|Click)/.exec(raw)?.[1];
    if (category === 'Run code') return 'Run code that can change or delete files';
    if (category) return category;
    return describeCommand(raw);
  }
  const source = raw.replace(/https?:\/\/\S+/gi, value => {
    try { return new URL(value).origin; } catch (_) { return '[link]'; }
  }).replace(/\b(?:sk-|ghp_|xoxb-|AKIA)[A-Za-z0-9_-]+\b/g, '[secret]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[value]');
  const flat = source.split(/\s+/).filter(Boolean).join(' ');
  return flat.length > MAX_LINE ? `${flat.slice(0, MAX_LINE)}...` : flat;
}
// What a blocked command will do, in words a person can judge. Built from the
// command itself, never from the agent, and it names files and places but never
// passes along values: only a file's own name, a host, a branch.
const SECRETISH = /\b(?:sk-|ghp_|gho_|xox[abp]-|AKIA)[A-Za-z0-9_-]+|[A-Za-z0-9_-]{40,}/;
function plainName(value) {
  const text = String(value || '').replace(/^['"]|['"]$/g, '');
  if (['.', './'].includes(text)) return 'this folder';
  if (['~', '~/', '$HOME'].includes(text)) return 'your home folder';
  if (!text || SECRETISH.test(text) || text.length > 80) return '';
  return text.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || text;
}
function listOf(names) {
  const named = names.map(plainName).filter(Boolean);
  if (!named.length) return '';
  if (named.length === 1) return named[0];
  if (named.length <= 3) return `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
  return `${named.slice(0, 2).join(', ')} and ${named.length - 2} more`;
}
// The files a delete names, as the card's Details list shows them: the home
// folder as ~, nothing that looks like a key, at most MAX_ITEMS.
const MAX_ITEMS = 200;
function shownItems(items) {
  const shown = [];
  for (const item of Array.isArray(items) ? items.slice(0, MAX_ITEMS) : []) {
    const text = String(item || '').replace(/^['"]|['"]$/g, '').trim()
      .replace(/^(?:\/home\/[^/\s]+|\/Users\/[^/\s]+|(?:\/mnt|\/cygdrive)?\/[A-Za-z]\/Users\/[^/\s]+|[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s]+)(?=$|[\\/])/i, '~');
    if (text && text.length <= 300 && !SECRETISH.test(text) && !shown.includes(text)) shown.push(text);
  }
  return shown;
}
function hostOf(text) {
  const url = /https?:\/\/[^\s'"]+/i.exec(text);
  if (url) { try { return new URL(url[0]).host; } catch (_) { return ''; } }
  const host = /(?:^|\s)(?:[\w.-]+@)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\S*)?(?=\s|$)/i.exec(text);
  return host ? host[1] : '';
}
// A connector tool (mcp_<server>_<tool> or mcp__<server>__<tool>) in words:
// what it does, to what, where. A title, file name or recipient is shown
// when the call names one; any other argument stays out.
const CONNECTOR_APPS = { gmail: 'Gmail', drive: 'Google Drive', calendar: 'Google Calendar', sheets: 'Google Sheets',
  docs: 'Google Docs', slides: 'Google Slides', slack: 'Slack', linear: 'Linear', notion: 'Notion', github: 'GitHub',
  jira: 'Jira', asana: 'Asana', hubspot: 'HubSpot' };
const CONNECTOR_THINGS = { gmail: 'an email', docs: 'a document', sheets: 'a spreadsheet', slides: 'a presentation',
  calendar: 'an event', drive: 'a file', slack: 'a message', linear: 'an issue', jira: 'an issue', notion: 'a page', asana: 'a task' };
const CONNECTOR_VERBS = { send: 'Send', delete: 'Delete', remove: 'Remove', trash: 'Delete', create: 'Create', add: 'Add',
  append: 'Add to', insert: 'Add to', update: 'Change', edit: 'Change', modify: 'Change', set: 'Change', post: 'Post',
  publish: 'Publish', share: 'Share', move: 'Move', reply: 'Reply to', forward: 'Forward', invite: 'Invite people to',
  write: 'Write', upload: 'Upload', copy: 'Copy', rename: 'Rename' };
function describeConnectorCall(raw) {
  const space = raw.indexOf(' ');
  const name = (space < 0 ? raw : raw.slice(0, space)).replace(/^mcp_+/, '');
  let args = {};
  try { args = JSON.parse(raw.slice(space + 1)) || {}; } catch (_) { /* no readable arguments */ }
  const words = name.split('_').filter(Boolean).map((word) => word.toLowerCase());
  const appKey = words.find((word) => CONNECTOR_APPS[word]);
  const server = words[0] || 'a connected app';
  const app = CONNECTOR_APPS[appKey] || server.charAt(0).toUpperCase() + server.slice(1);
  const nested = String(args.miaNestedAction || '');
  if (/^(delete|remove|trash|clear|cut|move)/i.test(nested)) {
    if (/^deleteSheet$/i.test(nested)) return `Delete a sheet in ${app}`;
    if (/^deleteDimension$/i.test(nested)) return `Delete rows or columns in ${app}`;
    if (/^(clear|delete|remove|trash)/i.test(nested)) return `Delete content in ${app}`;
    return `Move content in ${app}`;
  }
  const verbAt = words.findIndex((word) => CONNECTOR_VERBS[word]);
  if (verbAt < 0) return `Make a change in ${app}`;
  const rest = words.slice(verbAt + 1).filter((word) => !CONNECTOR_APPS[word] && word !== 'google' && word !== 'workspace');
  // Adding to a document or sheet names the document, not the rows or text being added.
  if (['append', 'insert'].includes(words[verbAt]) && rest.every((word) => ['values', 'rows', 'row', 'text', 'content', 'paragraph', 'cells'].includes(word))) rest.length = 0;
  const noun = rest.join(' ');
  let thing = !noun || ['message', 'email'].includes(noun) ? (CONNECTOR_THINGS[appKey] || (noun ? `a ${noun}` : 'an item'))
    : / /.test(noun) || noun.endsWith('s') ? noun : `${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}`;
  const label = ['title', 'name', 'subject', 'filename', 'summary'].map((key) => args && typeof args[key] === 'string' ? args[key] : '')
    .map((value) => value.replace(/\s+/g, ' ').trim()).find((value) => value && value.length <= 60 && !SECRETISH.test(value));
  if (label) thing += ` "${label}"`;
  const to = args && typeof args.to === 'string' && args.to.length <= 80 && !SECRETISH.test(args.to) ? ` to ${args.to}` : '';
  return `${CONNECTOR_VERBS[words[verbAt]]} ${thing}${to} ${appKey === 'gmail' ? 'with' : 'in'} ${app}`;
}

// A combined command is described by the part that made it need a yes.
function describeCommand(raw) {
  const parts = raw.split(/\s*(?:&&|\|\||;|\||\n)\s*/).filter((part) => /\S/.test(part) && !/^(?:cd|export|set)\b/.test(part));
  const described = parts.map(describeSegment);
  return described.find((line) => !line.startsWith('Run the command')) || described[0] || describeSegment(raw);
}

function describeSegment(segment) {
  const raw = segment;
  const words = segment.trim().replace(/^sudo\s+/, '').split(/\s+/);
  const [tool, sub, ...rest] = words;
  const args = words.slice(1).filter((word) => !word.startsWith('-'));
  const lower = String(tool || '').toLowerCase();
  if (['rm', 'rmdir', 'unlink', 'shred', 'truncate'].includes(lower)) {
    const named = listOf(args);
    return named ? `Delete ${named}` : 'Delete files';
  }
  if (lower === 'mv' && /\.Trash\b/.test(segment)) return `Move ${listOf(args.slice(0, -1)) || 'files'} to the Trash`;
  if (lower === 'find' && /\s-delete\b/.test(segment)) return `Delete files found in ${plainName(args[0]) || 'a folder'}`;
  if (lower === 'git') {
    if (sub === 'push') {
      const [remote, branch] = rest.filter((word) => !word.startsWith('-'));
      return `Push your changes to ${[remote, branch].map(plainName).filter(Boolean).join('/') || 'the remote repository'}`;
    }
    if (sub === 'reset') return 'Discard every uncommitted change in this project';
    if (sub === 'clean') return 'Delete the files git does not track in this project';
    if (sub === 'branch') return `Delete the branch ${plainName(rest.filter((word) => !word.startsWith('-'))[0]) || ''}`.trim();
  }
  if (lower === 'gh') {
    const action = { create: 'Open', merge: 'Merge', close: 'Close', delete: 'Delete', comment: 'Comment on', edit: 'Edit' }[rest[0]];
    const thing = { pr: 'a pull request', issue: 'an issue', release: 'a release', repo: 'a repository', gist: 'a gist' }[sub];
    if (action && thing) return `${action} ${thing} on GitHub`;
  }
  if (['npm', 'pnpm', 'yarn'].includes(lower) && sub === 'publish') return 'Publish this package to the npm registry';
  if (lower === 'twine') return 'Publish this package to PyPI';
  if (lower === 'docker' && sub === 'push') return 'Publish a container image';
  if (['curl', 'wget', 'http'].includes(lower)) return `Send data to ${hostOf(segment) || 'a website'}`;
  if (['mail', 'mailx', 'sendmail', 'mutt', 'msmtp'].includes(lower)) return 'Send an email';
  if (['scp', 'sftp', 'rsync'].includes(lower)) return `Copy files to ${hostOf(segment) || 'another computer'}`;
  if (lower === 'ssh') return `Run a command on ${hostOf(segment) || 'another computer'}`;
  const cloud = { aws: 'AWS', gcloud: 'Google Cloud', az: 'Azure', kubectl: 'Kubernetes', terraform: 'cloud infrastructure' }[lower];
  if (cloud) return `Make a change in ${cloud}`;
  if (/^mcp_/.test(raw)) return describeConnectorCall(raw);
  return tool ? `Run the command ${plainName(tool) || 'shown'}` : 'Do this action';
}

// items: the files a delete names. The line names them, and past three the
// card's Details button lists every one.
function approvalCard(summary, chatOutput, whatHappens, repeatable = false, items = []) {
  const shown = shownItems(items);
  const named = shown.length ? listOf(shown) : '';
  const base = actionLine(summary);
  const line = (named && !/^Move /.test(base) ? `Delete ${named}` : base) + (repeatable ? ', and keep editing it in this reply' : '');
  const text = `Do you approve?\n\n${line}`;
  const list = shown.length > 3 ? { items: shown } : {};
  if (chatOutput !== 'verbose') return { text, line, ...list };
  // The raw gate summary can contain command arguments, connector data, or a
  // credential-bearing URL. It is authority for the exact-call gate, not chat
  // or event metadata. Verbose mode explains the scope without persisting it.
  const detail = repeatable
    ? 'This approval covers that action and further edits to the same document in this reply.'
    : 'This approval covers this action once in this reply.';
  return { text: `${text}\n\n${detail}`, line, summary: line, ...list };
}

const ANSWERS = {
  approved: 'Approved once. Run exactly the same call again now. Any other call needs its own approval.',
  declined: 'The user said no. Nothing ran. Do not try again or reach the same result another way unless they ask.',
  expired: 'The user did not answer, so nothing ran. Tell them what is waiting. They can ask for it again.',
};

// scheduledRun(sessionId) -> null when the session is not a live scheduled run,
// else { scope, enabled, requester, conversationId, present }. present is
// absent when the run has no chat that can show a card. ran({ sessionId, tool,
// category, summary, ok }) hears of each call that ran, for the team's log.
function createGateState({ answerWindowMs = ANSWER_WINDOW_MS, scheduledRun = null, ran = () => {} } = {}) {
  const scopes = new Map();
  const sessions = new Map();
  const requests = new Map();
  const open = new Map();
  // Folders of the person's own files they let Mia use, per person and chat.
  // A yes lasts for that person's chat until Mia restarts.
  const folderGrants = new Map();
  const MAX_FOLDER_GRANT_CHATS = 500;

  function folderGrantKey(state) {
    const requester = String(state.requester || '').trim().toLowerCase();
    if (!requester) return null;
    return JSON.stringify([requester, String(state.conversationId || state.scope || '')]);
  }

  function folderGranted(state, folder) {
    const key = folderGrantKey(state);
    const granted = key && folderGrants.get(key);
    return !!(folder && granted && granted.has(folder));
  }
  function grantFolder(state, folder) {
    const chat = folderGrantKey(state);
    if (!folder || !chat) return;
    if (!folderGrants.has(chat) && folderGrants.size >= MAX_FOLDER_GRANT_CHATS) folderGrants.delete(folderGrants.keys().next().value);
    if (!folderGrants.has(chat)) folderGrants.set(chat, new Set());
    folderGrants.get(chat).add(folder);
  }
  const copies = new Map(); // a copy's session -> { scope, writer }

  function forget(id) {
    sessions.delete(id);
    copies.delete(id);
  }
  function trim() {
    while (sessions.size > MAX_SESSIONS) forget(sessions.keys().next().value);
  }

  function dropRequests(state) {
    for (const request of state.blocked.values()) requests.delete(request.id);
    state.blocked.clear();
  }

  function settle(approval, status) {
    if (!open.delete(approval.id)) return;
    clearTimeout(approval.timer);
    approval.finish(status);
  }

  async function showApproval(state, summary, whatHappens = '', repeatable = false, items = []) {
    const id = crypto.randomUUID();
    const epoch = state.epoch;
    let record;
    try { record = await state.present({ id, summary, whatHappens, repeatable, items, requester: state.requester }); }
    catch (_) { return 'declined'; }
    if (state.epoch !== epoch || scopes.get(state.scope) !== state) {
      await record('declined');
      return 'declined';
    }
    const status = await new Promise(finish => {
      const approval = { id, requester: state.requester, conversationId: state.conversationId, scope: state.scope, epoch, finish, line: approvalCard(summary, '', '', repeatable, items).line };
      approval.timer = setTimeout(() => settle(approval, 'expired'), answerWindowMs);
      open.set(id, approval);
    });
    await record(status);
    return status;
  }

  function bind(session, { scope, conversationId, enabled, requester, present }) {
      const state = scopes.get(scope) || { blocked: new Map(), unlocked: new Set(), repeatable: new Set() };
      for (const approval of [...open.values()]) if (approval.scope === scope) settle(approval, 'declined');
      dropRequests(state);
      state.unlocked.clear();
      state.repeatable = new Set();
      Object.assign(state, { scope, epoch: (state.epoch || 0) + 1, conversationId, enabled: enabled !== false, requester, present });
      scopes.set(scope, state);
      for (const [id, assigned] of sessions) if (assigned === scope) forget(id);
      for (const id of [session.sessionId, session.storedSessionId]) {
        if (typeof id !== 'string' || !id) continue;
        forget(id);
        sessions.set(id, scope);
      }
      trim();
  }

  // A scheduled run binds once, on its first gated call, and keeps that scope
  // (and any yes given in it) for the rest of the run. The setting is read on
  // every call, so turning ask-before-do off mid-run applies at once.
  // -> { allow: true } | { allow: false, message } | null (not a scheduled run)
  async function decideScheduled(id, what) {
    let run = null;
    try { run = scheduledRun ? await scheduledRun(id) : null; } catch (_) { run = null; }
    if (!run || !run.scope) return id.startsWith('cron_') ? { allow: false, message: scheduledRunMessage(what) } : null;
    if (run.enabled === false) return { allow: true };
    if (typeof run.present !== 'function') return { allow: false, message: scheduledRunMessage(what) };
    const state = scopes.get(run.scope);
    if (!state) {
      bind({ sessionId: id }, run);
    } else if (sessions.get(id) !== run.scope) {
      forget(id);
      sessions.set(id, run.scope);
      trim();
    }
    if (state) state.enabled = true;
    return null;
  }

  return {
    // Called once per user turn, before the turn is submitted.
    bindTurn: bind,
    // Ties a copy's session to its bot's turn, so the writer copy's request
    // shows in the bot's chat. A session the gate already knows is never
    // turned into a copy, and the next turn of that chat drops the tie.
    linkCopy(parentSessionId, childSessionId, { writer = false } = {}) {
      const scope = sessions.get(String(parentSessionId || ''));
      const child = String(childSessionId || '');
      if (!scope || !child || sessions.has(child)) return false;
      sessions.set(child, scope);
      copies.set(child, { scope, writer: writer === true });
      trim();
      return copies.has(child);
    },
    unlinkCopy(childSessionId) {
      const child = String(childSessionId || '');
      if (copies.has(child)) forget(child);
    },
    copyOf(sessionId) { return copies.get(String(sessionId || '')) || null; },
    // Browser work has already resolved the real native target. Keep the tool
    // call suspended and consume this answer for this operation only.
    async authorizeBrowser({ sessionId, summary }) {
      const state = scopes.get(sessions.get(String(sessionId || '')));
      const copy = copies.get(String(sessionId || ''));
      if (!state || (copy && !copy.writer)) return false;
      const epoch = state.epoch;
      const allowed = !state.enabled || (await showApproval(state, String(summary || 'this browser action')) === 'approved'
        && scopes.get(state.scope) === state && state.epoch === epoch);
      if (allowed) ran({ sessionId, tool: 'mia_browser_work', category: 'send', summary, ok: true });
      return allowed;
    },
    // What /decide answers: a scheduled run is looked up and bound first.
    async decideAny(body) {
      const id = String((body && body.sessionId) || '');
      if (id.startsWith('cron_') || !sessions.has(id)) {
        const scheduled = await decideScheduled(id, String((body && body.summary) || 'this action').slice(0, 1200));
        if (scheduled) return scheduled;
      }
      return this.decide(body);
    },
    decide({ sessionId, summary, fingerprint, repeatKey, folderKey, items }) {
      const id = String(sessionId || '');
      const what = String(summary || 'this action').slice(0, 1200);
      if (id.startsWith('cron_') && !sessions.has(id)) return { allow: false, message: scheduledRunMessage(what) };
      const state = scopes.get(sessions.get(id));
      const copy = copies.get(id);
      if (copy && !copy.writer) return { allow: false, message: copyMessage(what) };
      // Delegated work and unknown sessions have no user to answer them.
      if (!state) return { allow: false, message: noUserMessage(what) };
      if (!state.enabled) return { allow: true };
      const key = String(fingerprint || '');
      const repeat = /^[a-f0-9]{64}$/.test(String(repeatKey || '')) ? String(repeatKey) : '';
      const folder = /^[a-f0-9]{64}$/.test(String(folderKey || '')) ? String(folderKey) : '';
      if (folderGranted(state, folder)) return { allow: true };
      if (key && state.unlocked.delete(key)) return { allow: true };
      // More edits to an item the person already said yes to, in this same reply.
      if (repeat && state.repeatable.has(repeat)) return { allow: true };
      let request = state.blocked.get(key);
      if (!request) {
        request = { id: crypto.randomUUID(), key, repeat, folder, summary: what, items: Array.isArray(items) ? items.slice(0, MAX_ITEMS).map(String) : [], state };
        state.blocked.set(key, request);
        requests.set(request.id, request);
      }
      return { allow: false, message: blockedMessage(what, request.id) };
    },
    // Waits for the user's answer. The tool call stays open until then.
    async requestApproval({ requestId, whatHappens }) {
      const request = requests.get(String(requestId || ''));
      if (!request) return { approved: false, message: 'That request is no longer open. Try the action again to get a new one.' };
      if (request.answer) return request.answer;
      request.answer = (async () => {
        const { state } = request;
        const epoch = state.epoch;
        const status = await showApproval(state, request.summary, whatHappens, !!request.repeat, request.items);
        requests.delete(request.id);
        if (state.blocked.get(request.key) === request) state.blocked.delete(request.key);
        const approved = status === 'approved' && state.epoch === epoch;
        if (approved) state.unlocked.add(request.key);
        if (approved && request.repeat) state.repeatable.add(request.repeat);
        if (approved && request.folder) grantFolder(state, request.folder);
        return { approved, message: ANSWERS[approved ? 'approved' : status === 'approved' ? 'declined' : status] };
      })().catch(() => {
        requests.delete(request.id);
        if (request.state.blocked.get(request.key) === request) request.state.blocked.delete(request.key);
        return { approved: false, message: 'The request could not be shown, so nothing ran. Tell the user what is waiting.' };
      });
      return request.answer;
    },
    // The signed-in user's answer. This is the only way to approve.
    answer({ id, requester, approved }) {
      const approval = open.get(String(id || ''));
      if (!approval) return 'gone';
      if (String(approval.requester || '').toLowerCase() !== String(requester || '').toLowerCase()) return 'forbidden';
      settle(approval, approved === true ? 'approved' : 'declined');
      return 'answered';
    },
    // What an open request asks for, as its card says it.
    lineOf: (id) => open.get(String(id || ''))?.line || null,
    // A stopped turn takes its open requests with it.
    cancelConversation(conversationId) {
      for (const approval of [...open.values()]) {
        if (approval.conversationId === conversationId) settle(approval, 'declined');
      }
    },
    // The same for a run with no conversation of its own on this computer.
    cancelScope(scope) {
      for (const approval of [...open.values()]) if (approval.scope === scope) settle(approval, 'declined');
    },
  };
}

// options.scheduledRun: see createGateState. options.copies: a createBotCopies()
// whose routes are served here too, behind the same token.
async function createAskBeforeDoGate(options) {
  const state = createGateState(options);
  const token = crypto.randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${token}`);
  const routes = { '/decide': (body) => state.decideAny(body), '/request': state.requestApproval,
    '/ran': (body) => { options?.ran?.(body); return {}; },
    ...(options && options.copies ? options.copies.routes({ linkCopy: state.linkCopy, unlinkCopy: state.unlinkCopy, copyOf: state.copyOf }) : {}) };
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const supplied = Buffer.from(String(req.headers.authorization || ''));
    const authorized = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
    const route = routes[req.url];
    if (req.method !== 'POST' || !route || !authorized || req.headers.origin) {
      res.writeHead(403);
      return res.end('{}');
    }
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new Error('too large');
        chunks.push(chunk);
      }
      res.end(JSON.stringify(await route(JSON.parse(Buffer.concat(chunks).toString('utf8')))));
    } catch (_) {
      if (!res.writableEnded) { res.writeHead(400); res.end('{}'); }
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    token,
    bindTurn: state.bindTurn,
    authorizeBrowser: state.authorizeBrowser,
    answer: state.answer,
    lineOf: state.lineOf,
    cancelConversation: state.cancelConversation,
    cancelScope: state.cancelScope,
    async stop() { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); },
  };
}

module.exports = {
  scheduledRunMessage, actionLine, approvalCard, createAskBeforeDoGate, createGateState };
