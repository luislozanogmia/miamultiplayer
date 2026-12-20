'use strict';
(() => {
  const access = /^#access=([a-f0-9]{64})$/.exec(location.hash);
  if (access) {
    window.history.replaceState(null, '', location.pathname);
    sessionStorage.setItem('labAccess', access[1]);
  }
  const token = sessionStorage.getItem('labAccess');
  const $ = (id) => document.getElementById(id);
  const esc = (v) =>
    String(v ?? '').replace(
      /[&<>"']/g,
      (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x],
    );
  const icons = {
    overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    all: 'M9 5h12M9 12h12M9 19h12M3 5l1 1 2-2M3 12l1 1 2-2M3 19l1 1 2-2',
    browser: 'M3 4h18v16H3zM3 9h18M6 6.5h.1M9 6.5h.1',
    voice: 'M3 10v4M7.5 6v12M12 2v20M16.5 7v10M21 10v4',
    multiplayer:
      'M15 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M16 4a3.5 3.5 0 0 1 0 7M17 14q5 1 5 7',
    sdk: 'M12 2 2 7l10 5 10-5zM2 7v10l10 5 10-5V7M12 12v10M7 4.5l10 5',
    automation: 'M13 2 4 14h7l-1 8 10-13h-8z',
    machines: 'M2 4h20v13H2zM12 17v4M7 21h10',
    regression: 'M3 4v16h18M6 14l4-5 4 3 7-8M16 4h5v5',
    release: 'M12 2 3 6v6q0 6 9 10 9-4 9-10V6zM8 12l3 3 5-6',
    refresh: 'M21 4v6h-6M3 20v-6h6M5 8a8 8 0 0 1 15-1l1 3M3 14l1 3a8 8 0 0 0 15-1',
    run: 'M6 4v16l14-8z',
    export: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
    git: 'M6 3v12m0 0a3 3 0 1 0 .1 0M6 12q12 0 12-5m0 0a2.5 2.5 0 1 0-.1 0',
    arrow: 'M4 12h16m-6-6 6 6-6 6',
  };
  const icon = (k) =>
    `<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7" fill="${k === 'run' ? 'currentColor' : 'none'}"><path d="${icons[k]}"/></svg>`;
  const names = {
    overview: 'Overview',
    all: 'All tests',
    browser: 'Browser',
    voice: 'Voice',
    multiplayer: 'Multiplayer',
    sdk: 'Platform SDK',
    automation: 'Automation',
    machines: 'Test machines',
    regression: 'Regression',
    release: 'Release',
  };
  let state = { suites: [], runs: [] },
    page = 'overview',
    online = false,
    filter = '',
    tier = '',
    status = '',
    snapshot = '',
    timer,
    requesting = false,
    submitting = false,
    frames = [],
    panes = [],
    evidenceKey = '',
    noticeTimer;
  const testFiles = (s) => s.testFiles || [];
  const failedRun = (r) => ['failed', 'timed-out', 'interrupted'].includes(r.status);
  const busy = (r) => ['queued', 'running'].includes(r.status);
  const active = () => state.runs.some(busy);
  const suite = (id) => state.suites.find((s) => s.id === id);
  const recent = (id) => state.runs.find((r) => r.suiteId === id);
  const label = (s) =>
    s.tier === 'inventory'
      ? 'inventory'
      : !s.runnable
        ? 'blocked'
        : recent(s.id)?.status || s.status || 'ready';
  const group = () =>
    state.suites.filter(
      (s) =>
        ['overview', 'all', 'regression'].includes(page) ||
        s.area === page ||
        (page === 'release' && s.tier === 'release'),
    );
  const ms = (v) =>
    Number.isFinite(v)
      ? v < 1000
        ? Math.round(v) + ' ms'
        : v < 60000
          ? (v / 1000).toFixed(1) + ' s'
          : (v / 60000).toFixed(1) + ' min'
      : '—';
  const time = (r) => r.finishedAt || r.startedAt || r.createdAt || r.queuedAt;
  const date = (v) =>
    v
      ? new Date(v).toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          second: '2-digit',
        })
      : '—';
  const badge = (v) =>
    `<span class="status ${esc(v)}">${esc(v?.replace(/^./, (c) => c.toUpperCase()))}</span>`;
  const stat = (name, val, desc) =>
    `<div class="stat"><label>${esc(name)}</label><strong>${esc(val)}</strong><small>${esc(desc)}</small></div>`;
  const empty = (title, body) => `<div class="empty"><strong>${esc(title)}</strong>${esc(body)}</div>`;
  const section = (title, body, extra = '') =>
    `<section><div class="sectionHead"><h2>${esc(title)}</h2><div class="spacer"></div>${extra}</div>${body}</section>`;
  const table = (titles, rows) =>
    `<div class="tableBox"><table><thead><tr>${titles.map((t) => '<th>' + esc(t) + '</th>').join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  const action = (key, id, text, cls = 'link') =>
    `<button class="${cls}" data-${key}="${esc(id)}">${esc(text)}</button>`;
  const title = (s) => action('suite', s.id, s.name);
  function notify(text) {
    $('notice').textContent = text;
    $('notice').hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => ($('notice').hidden = true), 4500);
  }
  function modal(title, body) {
    $('modalTitle').textContent = title;
    $('dialogBody').innerHTML = body;
    if (!$('modal').open) $('modal').showModal();
  }
  function distribution() {
    const inventory = new Map();
    for (const s of state.suites)
      for (const file of testFiles(s)) {
        if (!inventory.has(s.area)) inventory.set(s.area, new Set());
        inventory.get(s.area).add(file);
      }
    const rows = [...inventory].map(([k, set]) => [k, set.size]).sort((a, b) => b[1] - a[1]);
    const biggest = Math.max(1, ...rows.map((r) => r[1]));
    return `<div class="panel"><div class="sectionHead"><h2>Test inventory</h2><div class="spacer"></div><span class="eyebrow">Files by area</span></div><div class="dist">${rows.map(([k, n]) => `<a href="#${esc(k)}" class="barrow"><span>${esc(names[k] || k)}</span><span class="track"><span class="fill" style="width:${(100 * n) / biggest}%"></span></span><span class="num">${n}</span></a>`).join('')}</div></div>`;
  }
  function history(runs) {
    const rows = runs
      .filter((r) => Number.isFinite(r.durationMs) && !busy(r))
      .slice(0, 30)
      .reverse();
    const max = Math.max(1, ...rows.map((r) => r.durationMs));
    return `<div class="panel"><div class="sectionHead"><h2>Run duration</h2><div class="spacer"></div><span class="eyebrow">Last ${rows.length} runs</span></div>${rows.length ? `<div class="axis"><span>${ms(max)}</span><span>Max</span></div><div class="durationChart">${rows.map((r) => `<button class="column ${failedRun(r) ? 'failed' : esc(r.status)}" data-run="${esc(r.id)}" title="${esc(suite(r.suiteId)?.name || r.suiteId)} · ${ms(r.durationMs)} · ${esc(r.status)}" aria-label="Open ${esc(r.suiteId)} run of ${ms(r.durationMs)}" style="height:${Math.max(2, (100 * r.durationMs) / max)}%"></button>`).join('')}</div><div class="axis"><span>Oldest</span><span>Latest</span></div><div class="row legend"><span><i class="swatch"></i>Passed</span><span><i class="swatch hatch"></i>Failed</span></div>` : empty('No completed runs', 'Choose Run tests to record the first result.')}</div>`;
  }
  function runTable(runs) {
    if (!runs.length) return empty('No runs yet', 'Completed results will appear here.');
    return table(
      ['Suite', 'Result', 'Passed', 'Failed', 'Skipped', 'Duration', 'Recorded'],
      runs.map(
        (r) =>
          `<tr><td>${action('run', r.id, suite(r.suiteId)?.name || r.suiteId)}</td><td>${badge(r.status)}</td><td>${esc(r.passed ?? '—')}</td><td>${esc(r.failed ?? '—')}</td><td>${esc(r.skipped ?? '—')}</td><td class="duration">${ms(r.durationMs)}</td><td class="muted">${esc(date(time(r)))}</td></tr>`,
      ),
    );
  }
  function stats(suites) {
    const last = suites.map((s) => recent(s.id)).filter(Boolean);
    const passed = last.filter((r) => r.status === 'passed').length,
      failed = last.filter(failedRun).length;
    const unavailable = suites.filter((s) => !s.runnable).length;
    const files = new Set(suites.flatMap(testFiles)).size;
    return `<div class="stats">${stat('Test files', files, suites.filter((s) => s.tier !== 'inventory').length + ' registered suites')}${stat('Runnable', suites.length - unavailable, unavailable + ' blocked')}${stat('Latest passes', passed, last.length + ' suites with history')}${stat('Latest failures', failed, last.filter(busy).length + ' queued or running')}</div>`;
  }
  function filtered() {
    const q = filter.toLowerCase().trim();
    return group().filter(
      (s) =>
        (!tier || s.tier === tier) &&
        (!status || label(s) === status) &&
        [s.name, s.area, s.id, s.description, ...(s.files || [])].some((t) => t?.toLowerCase().includes(q)),
    );
  }
  function suiteTable() {
    const rows = filtered();
    return rows.length
      ? table(
          ['Suite', 'Tier', 'Files', 'Status', 'Last run', ''],
          rows.map(
            (s) =>
              `<tr><td>${title(s)}</td><td>${esc(s.tier)}</td><td>${s.files?.length || 0}</td><td>${badge(label(s))}</td><td class="muted">${esc(date(time(recent(s.id) || {})))}</td><td>${s.runnable ? action('start', s.id, 'Run', 'smallRun') : action('suite', s.id, 'Requirements')}</td></tr>`,
          ),
        )
      : empty('No matching suites', 'Try another filter or area.');
  }
  function select(id, all, items, value) {
    return `<select id="${id}" aria-label="${esc(all)}"><option value="">${esc(all)}</option>${[...new Set(items)].map((t) => `<option value="${esc(t)}" ${value === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  }
  function catalog() {
    const list = group();
    return section(
      'Test suites',
      `<div class="filters"><input type="search" id="find" aria-label="Search suite or file" placeholder="Search suites and files" value="${esc(filter)}">${select(
        'tier',
        'All tiers',
        list.map((s) => s.tier),
        tier,
      )}${select('status', 'All statuses', list.map(label), status)}</div><div id="suiteTable">${suiteTable()}</div>`,
    );
  }
  function filesTable() {
    const node = $('fileList');
    if (!node) return;
    const q = filter.trim().toLowerCase();
    const rows = filtered().flatMap((s) =>
      testFiles(s)
        .filter((f) => !q || f.toLowerCase().includes(q) || s.name.toLowerCase().includes(q))
        .map((f) => [s, f]),
    );
    node.innerHTML = section(
      'Test files · ' + rows.length,
      table(
        ['File', 'Suite', 'Execution'],
        rows.map(
          ([s, f]) =>
            `<tr><td><code>${esc(f)}</code></td><td>${title(s)}</td><td>${s.runnable ? 'Via suite' : 'Inventory only'}</td></tr>`,
        ),
      ),
    );
  }
  function regression() {
    const records = state.runs.filter((r) => !busy(r) && Number.isFinite(r.durationMs));
    const rows = state.suites
      .map((s) => {
        const [curr, prior] = records.filter((r) => r.suiteId === s.id);
        if (!prior) return '';
        const delta = curr.durationMs - prior.durationMs;
        return `<tr><td>${title(s)}</td><td>${action('run', prior.id, ms(prior.durationMs))}</td><td>${action('run', curr.id, ms(curr.durationMs))}</td><td>${delta < 0 ? '−' : delta > 0 ? '+' : ''}${ms(Math.abs(delta))}</td><td>${badge(prior.status)} → ${badge(curr.status)}</td></tr>`;
      })
      .filter(Boolean);
    return (
      section(
        'Latest two runs per suite',
        rows.length
          ? table(['Suite', 'Previous', 'Latest', 'Change', 'Result'], rows)
          : empty('Two runs needed', 'Run the same suite twice to compare duration and outcomes.'),
      ) + section('Run history', runTable(state.runs))
    );
  }
  function render() {
    const list = group();
    const machine = page === 'machines';
    $('lanes').hidden = !machine;
    if (machine && !$('lanes').hasAttribute('src')) $('lanes').src = 'lanes.html';
    if (!machine) $('lanes').removeAttribute('src');
    $('heading').textContent = names[page];
    $('crumb').innerHTML = 'Mia Lab<i>/</i><b>' + esc(names[page]) + '</b>';
    document.title = names[page] + ' · Mia Lab';
    for (const link of $('nav').querySelectorAll('a')) {
      const on = link.hash === '#' + page;
      link.classList.toggle('active', on);
      if (on) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    $('revision').innerHTML = icon('git') + esc(String(state.revision || 'Local checkout'));
    $('export').disabled = !online && !state.suites.length;
    $('run').disabled = !online || active() || submitting || !list.some((s) => s.runnable);
    $('run').innerHTML = icon('run') + (active() ? 'Running…' : 'Run tests');
    const container = $('content');
    if (!online && !state.suites.length) {
      container.innerHTML = empty(
        'Lab server unavailable',
        'Start node lab/server/server.cjs and open its local address.',
      );
      return;
    }
    const focus = document.activeElement?.id;
    const pos = focus === 'find' ? $('find').selectionStart : null;
    const failures = list
      .filter((s) => s.runnable && recent(s.id) && failedRun(recent(s.id)))
      .map((s) => s.id);
    $('controls').innerHTML = failures.length
      ? '<div class="actionbar"><button id="retry">Rerun failed suites (' +
        failures.length +
        ')</button></div>'
      : '';
    if (failures.length) $('retry').onclick = () => run(failures);
    if (page === 'overview') {
      container.innerHTML =
        stats(list) +
        '<div class="charts">' +
        distribution() +
        history(state.runs) +
        '</div>' +
        section(
          'Recent runs',
          runTable(state.runs.slice(0, 7)),
          '<a class="link" href="#regression">View history ' + icon('arrow') + '</a>',
        ) +
        section(
          'Test suites',
          suiteTable(),
          '<a class="link" href="#all">All tests ' + icon('arrow') + '</a>',
        );
    } else if (page === 'regression') container.innerHTML = history(state.runs) + regression();
    else if (machine)
      container.innerHTML =
        '<p class="hint">Manual checks · Lane labels are saved locally and do not count as automated results.</p>' +
        (list.length ? catalog() : '');
    else {
      container.innerHTML = (page === 'browser' ? '<div id="evidence"></div>' : '') + stats(list) + catalog();
      if (page === 'browser') window.labEvidence($('evidence'), frames, panes);
      if (page === 'all') container.insertAdjacentHTML('beforeend', '<div id="fileList"></div>');
      if (page === 'all') filesTable();
      if (page !== 'all')
        container.insertAdjacentHTML(
          'beforeend',
          section(
            'Recent runs',
            runTable(state.runs.filter((r) => list.some((s) => s.id === r.suiteId)).slice(0, 8)),
          ),
        );
    }
    if (focus === 'find' && $('find')) {
      $('find').focus();
      $('find').setSelectionRange(pos, pos);
    }
  }
  function details(id) {
    const s = suite(id);
    if (!s) return;
    modal(
      s.name,
      `<p>${esc(s.description)}</p><p>${badge(label(s))} · ${esc(s.tier)} · ${esc(names[s.area] || s.area)}</p>${s.reason ? '<p>' + esc(s.reason) + '</p>' : ''}${s.files?.length ? '<details open><summary>' + s.files.length + ' test files</summary><pre>' + esc(s.files.join('\n')) + '</pre></details>' : ''}<div class="actionbar">${s.runnable ? action('start', id, 'Run suite', 'primary') : ''}${recent(id) ? action('run', recent(id).id, 'Last result') : ''}</div>`,
    );
  }
  async function result(id) {
    const r = state.runs.find((r) => r.id === id);
    if (!r) return;
    modal(
      suite(r.suiteId)?.name || r.suiteId,
      `<p>${badge(r.status)} · ${esc(date(time(r)))} · ${ms(r.durationMs)}</p><p>Revision <code>${esc(r.revision || 'Unrecorded')}</code> · Suite source <code>${esc(r.sourceRevision?.revision || 'Unrecorded')}</code></p><div id="output"></div>${suite(r.suiteId)?.runnable ? action('start', r.suiteId, 'Run again', 'primary') : ''}`,
    );
    const out = $('output');
    out.textContent = r.summary || 'Loading run details…';
    try {
      const data = await json('/api/lab/runs/' + encodeURIComponent(id));
      const run = data.run || data;
      out.innerHTML =
        '<pre>' + esc(run.output || run.summary || r.summary || 'No output recorded') + '</pre>';
    } catch {
      out.textContent = r.summary || 'No run output available.';
    }
  }
  function chooser() {
    const suites = filtered().filter((s) => s.tier !== 'inventory');
    modal(
      'Run tests',
      `<p>Select suites for this checkout. Each suite runs in sequence.</p><div class="tabs">${['quick', 'integration', 'experience', 'performance', 'release', 'all'].map((t) => action('pick', t, t === 'all' ? 'All available' : t[0].toUpperCase() + t.slice(1), '')).join('')}</div><div class="choices">${suites.map((s) => `<label class="choice"><input type="checkbox" value="${esc(s.id)}" data-tier="${esc(s.tier)}" ${!s.runnable ? 'disabled' : s.tier === 'quick' ? 'checked' : ''}><span>${esc(s.name)}<small>${esc(s.runnable ? s.tier + ' · ' + (s.files?.length || 0) + ' files' : s.reason || 'Unavailable')}</small></span></label>`).join('')}</div><div class="actionbar"><span id="selected"></span><div class="spacer"></div><button id="startSelected" class="primary">Run selected</button></div>`,
    );
    count();
  }
  const chosen = () =>
    [...document.querySelectorAll('.choices input:checked:not(:disabled)')].map((i) => i.value);
  function count() {
    const n = chosen().length;
    $('selected').textContent = n + ' selected';
    $('startSelected').disabled = !n;
  }
  async function json(path, init) {
    const res = await fetch(path, {
      cache: 'no-store', redirect: 'error', ...init,
      headers: { ...init?.headers, Authorization: 'Bearer ' + token },
    });
    const data = await res.json();
    if (!res.ok) throw Error(data.error || data.message || 'Request failed');
    return data;
  }
  async function run(suiteIds) {
    if (!online) {
      notify('Reconnect to the lab before starting tests.');
      return;
    }
    if (!suiteIds.length || submitting || active()) {
      notify('Wait for the current run to finish.');
      return;
    }
    submitting = true;
    $('modal').close();
    $('run').disabled = true;
    try {
      await json('/api/lab/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ suiteIds }),
      });
      notify('Queued ' + suiteIds.length + ' suite' + (suiteIds.length === 1 ? '' : 's'));
    } catch (e) {
      notify(e.message);
    } finally {
      submitting = false;
      refresh(true);
    }
  }
  async function refresh(force = false) {
    if (requesting) return;
    requesting = true;
    try {
      const next = await json('/api/lab/state');
      const key = JSON.stringify(next);
      const changed = force || !online || snapshot !== key || (page === 'browser' && evidenceKey !== key);
      snapshot = key;
      online = true;
      state = next;
      state.runs.sort((a, b) => new Date(time(b) || 0) - new Date(time(a) || 0));
      $('connection').textContent = active() ? 'Run in progress' : 'Connected locally';
      $('connection').className = 'live';
      if (page === 'browser') {
        evidenceKey = key;
        const loaded = await Promise.all(
          ['frames', 'panes'].map((k) => json('/api/lab/' + k).catch(() => [])),
        );
        if (JSON.stringify(loaded) !== JSON.stringify([frames, panes])) {
          [frames, panes] = loaded;
          if (!changed && page === 'browser') render();
        }
      }
      if (changed) render();
    } catch (e) {
      online = false;
      $('connection').textContent = 'Disconnected';
      $('connection').className = '';
      $('run').disabled = true;
      if (!state.suites.length) render();
      if (force) notify(e.message);
    } finally {
      requesting = false;
      clearTimeout(timer);
      timer = setTimeout(() => refresh(), active() ? 1100 : 7000);
    }
  }
  function route() {
    const key = location.hash.slice(1);
    page = Object.hasOwn(names, key) ? key : 'overview';
    filter = tier = status = '';
    if (online) render();
    if (page === 'browser') {
      evidenceKey = '';
      refresh(true);
    }
    window.scrollTo(0, 0);
  }
  for (let y = -3; y <= 3; y++)
    for (let x = -3; x <= 3; x++)
      if (Math.abs(x) + Math.abs(y) <= 3)
        $('mark').innerHTML += `<circle cx="${16 + x * 4.5}" cy="${16 + y * 4.5}" r="1.75"/>`;
  $('nav').innerHTML = Object.entries(names)
    .map(
      ([k, n]) =>
        (({ browser: '<span>Products</span>', machines: '<span>Operations</span>' })[k] || '') +
        `<a href="#${k}">${icon(k)}${n}</a>`,
    )
    .join('');
  $('refresh').innerHTML = icon('refresh');
  $('export').innerHTML = icon('export') + 'Export';
  $('run').onclick = chooser;
  $('close').onclick = () => $('modal').close();
  $('refresh').onclick = () => refresh(true);
  function download(content, type, extension) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([content], { type }));
    link.download = 'mia-lab-' + new Date().toISOString().slice(0, 10) + '.' + extension;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1500);
  }
  $('export').onclick = () => {
    modal(
      'Export lab results',
      '<p>Includes suite status and the latest 100 runs. Raw test logs stay on this machine.</p><div class="actionbar"><button id="json">JSON data</button><button class="primary" id="html">HTML report</button></div>',
    );
    $('json').onclick = () => {
      download(
        JSON.stringify({ ...state, ...(page === 'browser' ? { frames, panes } : {}) }, null, 2),
        'application/json',
        'json',
      );
      $('modal').close();
    };
    $('html').onclick = () => {
      const css = [...document.styleSheets]
        .flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText))
        .join('\n');
      const report = document.createElement('main');
      report.innerHTML =
        '<h1>Mia Lab</h1><p class="hint">' +
        esc(state.revision) +
        ' · ' +
        esc(date(Date.now())) +
        '</p><br>' +
        stats(state.suites) +
        '<div class="charts">' +
        distribution() +
        history(state.runs) +
        '</div>' +
        section('Latest results', runTable(state.suites.map((s) => recent(s.id)).filter(Boolean))) +
        section('Run history', runTable(state.runs));
      for (const el of report.querySelectorAll('a,button')) {
        el.removeAttribute('href');
        el.setAttribute('disabled', '');
      }
      download(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mia Lab report</title><style>' +
          css +
          'button:disabled{opacity:1}a,button{cursor:default}</style><body>' +
          report.outerHTML +
          '</body></html>',
        'text/html',
        'html',
      );
      $('modal').close();
    };
  };
  document.addEventListener('click', (event) => {
    const el = event.target.closest('button');
    if (!el) return;
    const d = el.dataset;
    if (d.suite) details(d.suite);
    if (d.run) result(d.run);
    if (d.start) run([d.start]);
    if (d.pick) {
      for (const i of document.querySelectorAll('.choices input:not(:disabled)'))
        i.checked = d.pick === 'all' || d.pick === i.dataset.tier;
      count();
    }
    if (el.id === 'startSelected') run(chosen());
  });
  document.addEventListener('change', (e) => {
    if (e.target.closest('.choices')) count();
    if (['tier', 'status'].includes(e.target.id)) {
      tier = $('tier').value;
      status = $('status').value;
      $('suiteTable').innerHTML = suiteTable();
      filesTable();
    }
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'find') {
      filter = e.target.value;
      $('suiteTable').innerHTML = suiteTable();
      filesTable();
    }
  });
  window.addEventListener('hashchange', route);
  route();
  refresh(true);
})();
