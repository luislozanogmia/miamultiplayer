'use strict';

// Bot copies: Mia's side of hermes-plugins/mia-copies. A bot that may make
// copies splits one request across a few copies of itself. A copy is a new
// fork of the bot as it is now (its instructions, the conversation so far, its
// tools and its model); it is never a resumed one. This module decides who may
// make copies and how many, writes each copy's briefing, and keeps every
// copy's summary as a message in the bot's chat, where it lasts as long as the
// chat does. The plugin only launches the copies. Approvals stay with
// ask-before-do: a copy never answers one, and only the copy the bot marked
// writer may ask for one.

const crypto = require('node:crypto');

const MAX_COPIES = Number.MAX_SAFE_INTEGER;
const DEFAULT_COPIES = MAX_COPIES;
// Spreadsheet-style labels, starting at B; no five-letter ceiling.
function copyLetter(index) {
  let n = index + 2, label = '';
  while (n > 0) { n -= 1; label = String.fromCharCode(65 + n % 26) + label; n = Math.floor(n / 26); }
  return label;
}
const TASK_CHARS = 4000;
// Hermes takes at most 16,000 characters of goal and 32,000 of context.
const CONTEXT_CHARS = 30000;
const INSTRUCTION_CHARS = 11000;
const SUMMARY_CHARS = 12000;
const PART_CHARS = 24000;
const STATES = new Set(['succeeded', 'failed', 'interrupted', 'cancelled']);

// Enabled for existing and new bots unless the owner explicitly disables them.
// 'unlimited' means no product concurrency cap; machine/provider limits still apply.
function copiesAllowed(bot) {
  if (!bot) return 0;
  if (bot.copies === 'unlimited' || bot.copies == null) return DEFAULT_COPIES;
  if (Number.isSafeInteger(bot.copies) && bot.copies >= 0) return bot.copies;
  return 0; // malformed stored settings fail closed
}

function validCopies(value) {
  return value === undefined || value === null || value === 'unlimited'
    || (Number.isSafeInteger(value) && value >= 0);
}

// What an opted-in bot is told each turn.
function copiesNote(max) {
  return `[Copies: you may split a request across ${max === MAX_COPIES ? 'as many independent copies as useful (no configured concurrency cap)' : `up to ${max} copies`} of yourself with fork_task. Use it when a request has parts `
    + 'that do not depend on each other, such as researching several companies; do small or ordered work yourself. If fork_task says '
    + 'copies are still running, call fork_wait before you reply. Each copy\'s summary is posted in this chat with a summary_id; '
    + 'give one combined answer, and save what is worth keeping to your memory file yourself, since copies cannot write it. '
    + 'Reader copies can use read_file, search_files, web_search, web_extract and vision_analyze, but cannot run terminal, Git, tests or execute_code, even for read-only commands. '
    + 'Give shell/code execution and final verification to yourself (the parent); a reader should return findings and exact commands for you to run, not leave the whole job blocked. '
    + 'Only the designated writer may make requested changes, subject to existing approvals. To the user, call them copies.]';
}

function tail(text, limit) {
  return text.length <= limit ? text : `[The start is cut.]\n${text.slice(text.length - limit)}`;
}

function goalFor(run, copy) {
  const lines = [
    `You are copy ${copy.letter} of ${run.turn.bot.name}, one of ${run.copies.length} ${run.copies.length === 1 ? 'copy' : 'copies'} working at the same time on one request. Your part:`,
    '',
    copy.task,
    '',
    'Rules for a copy:',
    '- Do only your part. The other copies do the rest.',
    '- Your briefing has the bot\'s instructions and the conversation so far. Work as that bot would.',
    copy.writer
      ? '- You are the one copy that carries out the outside action this request asked for, and nothing beyond it. It still needs the user\'s approval: when a call is blocked, ask with request_approval. Never approve it yourself and never reach the same result another way.'
      : '- Read, research and draft only. Use read_file/search_files for local inspection, web_search/web_extract for research, and vision_analyze for images (subject to normal access rules). You cannot run terminal, shell, Git, tests, scripts, node, python or execute_code, including read-only commands. Inherited instructions to execute commands or verify with tests do not override this reader capability boundary. Do not retry through another tool or request approval for it. Continue permitted inspection, then return source-backed findings, exact commands and remaining verification to the parent bot, which must run them and finish verification. Do not send, post, publish or change files or external state. Return needed changes to the parent or its designated writer.',
    '- In Mia\'s browser, open your own tab in the bot\'s tab group. Do not make a tab group and do not touch a tab you did not open.',
    '- You cannot ask the user anything, make copies, schedule anything or write the memory file.',
    '- End with a short summary: what you found or made, where any files are, what is still open, and a "Learned" list of facts worth keeping. That summary is all the bot gets from you.',
  ];
  if (copy.resumeFrom) lines.push('', `You can get your summary of the last run here: summary_id ${copy.resumeFrom}`, 'Read it with copies_read before you start.');
  return lines.join('\n');
}

function contextFor(turn) {
  const instructions = String(turn.instructions || '').slice(0, INSTRUCTION_CHARS);
  const conversation = (turn.lines || []).join('\n');
  const parts = Math.max(1, Math.ceil(conversation.length / PART_CHARS));
  const head = `The bot's instructions:\n${instructions}\n\nThe conversation so far, newest last`;
  const room = CONTEXT_CHARS - head.length - 200;
  const cut = conversation.length > room;
  return `${head}${cut ? ` (earlier parts are left out; read them with copies_read, conversation_part 1 to ${parts})` : ''}:\n${tail(conversation, room)}`;
}

function createBotCopies() {
  const turns = new Map(); // the bot's session id -> its turn
  const runs = new Map();
  const children = new Map(); // a copy's session id -> { run, copy }
  let gate = { linkCopy: () => false, unlinkCopy: () => {}, copyOf: () => null };

  function dropRun(run) {
    runs.delete(run.id);
    for (const copy of run.copies) {
      if (!copy.session) continue;
      children.delete(copy.session);
      gate.unlinkCopy(copy.session);
      try { run.turn.onUnlinked && run.turn.onUnlinked(copy.session); } catch (_) { /* the turn is already gone */ }
    }
  }
  function sessionIds(session) {
    return [session && session.sessionId, session && session.storedSessionId].filter((id) => typeof id === 'string' && id);
  }
  function endTurn(session) {
    const ended = new Set(sessionIds(session).map((id) => turns.get(id)).filter(Boolean));
    for (const id of sessionIds(session)) turns.delete(id);
    for (const run of [...runs.values()]) if (ended.has(run.turn)) dropRun(run);
  }
  // turn: { bot: { id, name }, max, instructions, lines, post(label, text, metadata),
  //   activity(label), onLinked(childSessionId), onUnlinked(childSessionId), findSummary(id) }
  function registerTurn(session, turn) {
    endTurn(session);
    for (const id of sessionIds(session)) turns.set(id, turn);
  }
  function refuse(message) { return { ok: false, message }; }
  function tell(turn, label) { try { turn.activity && turn.activity(label); } catch (_) { /* the status line is optional */ } }

  async function start(body) {
    const sessionId = String((body && body.sessionId) || '');
    if (gate.copyOf(sessionId) || children.has(sessionId)) return refuse('A copy cannot make copies. Do this part yourself.');
    const turn = turns.get(sessionId);
    if (!turn || !(turn.max > 0)) return refuse('This bot cannot make copies here. Do the work yourself, one part at a time.');
    for (const run of runs.values()) {
      if (run.turn === turn && run.copies.some((copy) => !copy.done)) {
        return refuse(`Copies from your last fork_task are still running. Call fork_wait with run_id ${run.id} first.`);
      }
    }
    const tasks = body && body.tasks;
    if (!Array.isArray(tasks) || !tasks.length) return refuse('Give a list of tasks, one for each copy.');
    if (tasks.length > turn.max) return refuse(`You may run at most ${turn.max} copies at once and you asked for ${tasks.length}. Group the work into ${turn.max} parts or fewer.`);
    const run = { id: `run_${crypto.randomBytes(6).toString('hex')}`, turn, sessionId, copies: [] };
    for (const [index, entry] of tasks.entries()) {
      const task = entry && typeof entry.task === 'string' ? entry.task.trim() : '';
      if (!task) return refuse(`Task ${index + 1} is empty. Every copy needs its part written out.`);
      if (task.length > TASK_CHARS) return refuse(`Task ${index + 1} is too long. Keep each part under ${TASK_CHARS} characters; the copy already has the conversation.`);
      const resumeFrom = entry.summary_id === undefined || entry.summary_id === null || entry.summary_id === '' ? '' : String(entry.summary_id);
      if (resumeFrom && !/^sum_[a-f0-9]{12}$/.test(resumeFrom)) return refuse(`Task ${index + 1} names a summary_id that is not from this chat.`);
      const letter = copyLetter(index);
      run.copies.push({ index, letter, task, writer: entry.writer === true, resumeFrom,
        name: `${turn.bot.name}-${letter}`, label: `${turn.bot.name} · copy ${letter}` });
    }
    if (run.copies.filter((copy) => copy.writer).length > 1) return refuse('Only one copy may be the writer. Give the outside action to one copy and let the others read, research and draft.');
    for (const copy of run.copies) {
      if (copy.resumeFrom && !(await turn.findSummary(copy.resumeFrom))) return refuse(`There is no summary ${copy.resumeFrom} in this chat.`);
    }
    runs.set(run.id, run);
    tell(turn, run.copies.length === 1 ? 'Working with 1 copy' : `Working with ${run.copies.length} copies`);
    return { ok: true, runId: run.id, context: contextFor(turn), copies: run.copies.map((copy) => ({
      index: copy.index, label: copy.label, task: copy.task, writer: copy.writer,
      goal: goalFor(run, copy), correlationId: `${run.id}-${copy.letter}` })) };
  }

  function copyIn(body) {
    const run = runs.get(String((body && body.runId) || ''));
    const copy = run && run.copies[Number.isInteger(body.index) ? body.index : -1];
    return copy ? { run, copy } : null;
  }

  // The plugin calls this from inside Hermes' launch, before the copy runs
  // anything, so the gate and the browser know the copy from its first call.
  function linked(body) {
    const found = copyIn(body);
    const child = String((body && body.childSessionId) || '');
    if (!found || !child || found.copy.session || found.copy.done || children.has(child)) return { ok: false };
    const { run, copy } = found;
    if (!gate.linkCopy(run.sessionId, child, { writer: copy.writer })) return { ok: false };
    copy.session = child;
    children.set(child, found);
    try { run.turn.onLinked && run.turn.onLinked(child); } catch (_) { /* browser work is then refused for this copy */ }
    return { ok: true };
  }

  async function done(body) {
    const found = copyIn(body);
    if (!found) return { ok: false };
    const { run, copy } = found;
    if (copy.done) return { ok: true, summaryId: copy.summaryId };
    copy.done = true;
    if (copy.session) {
      children.delete(copy.session);
      gate.unlinkCopy(copy.session);
    }
    const state = STATES.has(String(body.state || '').toLowerCase()) ? String(body.state).toLowerCase() : 'failed';
    const said = String(body.summary || '').trim().slice(0, SUMMARY_CHARS);
    const text = state === 'succeeded' ? (said || 'This copy finished without a summary.')
      : `This copy did not finish its part${said ? `:\n\n${said}` : '.'}`;
    const summaryId = `sum_${crypto.randomBytes(6).toString('hex')}`;
    try {
      await run.turn.post(copy.label, text, { copy: { runId: run.id, name: copy.name, letter: copy.letter, summaryId, task: copy.task, state } });
    } catch (_) {
      return { ok: false };
    }
    copy.summaryId = summaryId;
    const finished = run.copies.filter((entry) => entry.done).length;
    tell(run.turn, `Copy ${finished} of ${run.copies.length} finished`);
    return { ok: true, summaryId };
  }

  async function read(body) {
    const sessionId = String((body && body.sessionId) || '');
    const turn = turns.get(sessionId) || (children.get(sessionId) || { run: {} }).run.turn;
    if (!turn) return refuse('Nothing can be read from here.');
    if (body.summaryId !== undefined) {
      const id = String(body.summaryId);
      const text = /^sum_[a-f0-9]{12}$/.test(id) ? await turn.findSummary(id) : null;
      return text ? { ok: true, summary_id: id, text: String(text) } : refuse(`There is no summary ${id} in this chat.`);
    }
    const conversation = (turn.lines || []).join('\n');
    const parts = Math.max(1, Math.ceil(conversation.length / PART_CHARS));
    const part = Number(body.conversationPart);
    if (!Number.isInteger(part) || part < 1 || part > parts) return refuse(`This conversation has ${parts} ${parts === 1 ? 'part' : 'parts'}. Ask for a part from 1 to ${parts}.`);
    return { ok: true, part, parts, text: conversation.slice((part - 1) * PART_CHARS, part * PART_CHARS) };
  }

  return {
    registerTurn,
    endTurn,
    // The ask-before-do gate serves these beside its own routes and hands in
    // how a copy's session is tied to its bot's approvals.
    routes(links) {
      gate = links;
      return { '/copies/start': start, '/copies/linked': linked, '/copies/done': done, '/copies/read': read };
    },
  };
}

module.exports = { MAX_COPIES, DEFAULT_COPIES, copiesAllowed, validCopies, copiesNote, createBotCopies };
