// What the connector does with Mia: the same calls Flow's own page makes
// (frontend/ai-mode.js). What is said goes to Mia herself in her Flow chat,
// so the run is hers: her tools, her bots, the browser and her approvals.
// An approval is never answered from here; the person gives it in Mia.
import fs from 'node:fs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const short = (text, max) => { const t = String(text || '').trim(); return t.length > max ? `${t.slice(0, max)}…` : t; };

export function settings(env = process.env) {
  return {
    url: String(env.MIA_FLOW_URL || 'http://127.0.0.1:4870').replace(/\/+$/, ''),
    keyFile: env.MIA_FLOW_KEY_FILE || '',
    workspace: env.MIA_FLOW_WORKSPACE || 'solo',
    team: env.MIA_FLOW_TEAM || '',
  };
}

export function createFlow(options = {}) {
  const config = { ...settings(options.env), ...(options.config || {}) };
  const fetcher = options.fetch || fetch;
  const pause = options.sleep || sleep;
  let chat = '';
  let seen = 0;

  // The key is read when it is used and is never kept, logged or returned.
  function headers(body) {
    const out = { Accept: 'application/json', 'X-MiaOS-Workspace': config.workspace };
    const key = config.keyFile ? fs.readFileSync(config.keyFile, 'utf8').trim() : '';
    if (key) out.Authorization = `Bearer ${key}`;
    if (body) out['Content-Type'] = 'application/json';
    return out;
  }

  async function call(path, body) {
    let answer;
    try {
      answer = await fetcher(`${config.url}/api${path}`, { method: body ? 'POST' : 'GET', headers: headers(body), body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
    } catch {
      throw new Error("Mia can't be reached.");
    }
    if (answer.status === 401 || (answer.status >= 300 && answer.status < 400)) throw new Error('Mia did not accept this sign-in.');
    const data = await answer.json().catch(() => ({}));
    if (answer.status === 403) throw new Error(short(data && data.message, 300) || 'Mia did not accept this sign-in.');
    if (answer.status >= 400) throw new Error(short(data && (data.message || data.error) || `Mia answered ${answer.status}.`, 300));
    return data || {};
  }

  const events = (data) => (Array.isArray(data) ? data : Array.isArray(data.events) ? data.events : []);

  async function open() {
    if (chat) return chat;
    const data = await call('/conversations/ai-mode', config.team ? { teamWorkspace: config.team } : {});
    chat = data.conversation && data.conversation.id;
    if (!chat) throw new Error('Mia did not open Flow.');
    const latest = events(await call(`/conversations/${encodeURIComponent(chat)}/events?latest=true&limit=1`));
    seen = latest.reduce((max, ev) => Math.max(max, Number(ev.sequence) || 0), 0);
    return chat;
  }

  // New events since the last look, sorted into what Mia said, the steps she
  // took and what is waiting for the person's OK.
  async function look(into) {
    const id = await open();
    for (;;) {
      const batch = events(await call(`/conversations/${encodeURIComponent(id)}/events?afterSequence=${seen}&limit=100`));
      for (const ev of batch) {
        seen = Math.max(seen, Number(ev.sequence) || 0);
        const meta = ev.metadata && typeof ev.metadata === 'object' ? ev.metadata : {};
        const text = ev.content && typeof ev.content.text === 'string' ? ev.content.text : '';
        if (meta.askBeforeDo && meta.askBeforeDo.id) {
          const ask = meta.askBeforeDo;
          into.asks = into.asks.filter((item) => item.id !== ask.id);
          if ((ask.status || 'pending') === 'pending') into.asks.push({ id: ask.id, line: short(ask.line, 300), summary: short(ask.summary, 600) });
          continue;
        }
        if ((ev.senderType !== 'agent' && ev.senderType !== 'bot') || ev.deletedAt || meta.diagnostic === true || !text) continue;
        if (meta.progress === true) into.steps.push(short(text, 200));
        else into.said.push(text);
      }
      if (batch.length < 100) break;
    }
    const active = await call(`/conversations/${encodeURIComponent(id)}/dispatches/active`);
    into.working = Array.isArray(active.dispatches) && active.dispatches.length > 0;
    return into;
  }

  // Waits until Mia has answered and stopped, needs an OK, or the time is up.
  async function follow(seconds, sent, settling = sent) {
    const result = { said: [], steps: [], asks: [], working: false };
    const until = Date.now() + Math.max(0, Math.min(110, Number(seconds) || 0)) * 1000;
    let started = false;
    for (;;) {
      await look(result);
      started = started || result.working || result.said.length > 0;
      const settled = !result.working && (started || !sent);
      if (settled || result.asks.length || Date.now() >= until) break;
      await pause(1500);
    }
    // Mia's last message can land a moment after her run ends.
    for (let tries = 0; tries < 4 && settling && !result.working && !result.said.length; tries += 1) {
      await pause(800);
      await look(result);
    }
    return report(result, sent && !started);
  }

  function report(result, silent) {
    const out = {
      mia_said: result.said.join('\n\n'),
      steps: result.steps.slice(-20),
      needs_your_ok: result.asks.map((ask) => ({ what: ask.line, details: ask.summary })),
      still_working: result.working,
    };
    if (out.needs_your_ok.length) out.note = 'Mia is waiting for an OK. Only the person can give it, in Mia.';
    else if (result.working) out.note = 'Mia is still working. Use flow_check to see what she does next.';
    else if (silent) out.note = 'Mia has not started on this yet. Use flow_check in a moment.';
    return out;
  }

  return {
    async tell(text, seconds) {
      const words = String(text || '').trim();
      if (!words) throw new Error('Say what Mia should do.');
      const id = await open();
      await call(`/conversations/${encodeURIComponent(id)}/events`, {
        type: 'message',
        content: { text: words },
        clientIdempotencyKey: `flow-mcp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        metadata: { aiModeSaid: short(words, 2000) },
      });
      return follow(seconds === undefined ? 60 : seconds, true);
    },
    check(seconds) { return follow(seconds, false); },
    async stop() {
      const id = await open();
      const active = await call(`/conversations/${encodeURIComponent(id)}/dispatches/active`);
      const list = Array.isArray(active.dispatches) ? active.dispatches : [];
      await Promise.all(list.map((item) => call(`/conversations/${encodeURIComponent(id)}/dispatches/${encodeURIComponent(item.id)}/stop`, {})));
      return { stopped: list.length, note: list.length ? 'Mia was told to stop.' : 'Mia was not working on anything.' };
    },
  };
}
