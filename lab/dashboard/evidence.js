'use strict';
(() => {
  const labels = {
    typing: 'Typing',
    list: 'List scroll',
    page: 'Page scroll',
    burst: 'Rapid scroll',
    animation: 'Animation',
  };
  const ms = (n) => (Number.isFinite(n) ? n + ' ms' : '—');
  let active = 'typing',
    index = 0,
    playing;
  function render(root, frames, panes) {
    clearInterval(playing);
    const valid = frames.filter(
      (f) => Object.hasOwn(labels, f.summary?.name) && Array.isArray(f.rows) && f.rows.length,
    );
    const hasPanes =
      panes.length &&
      panes.every(
        (p) =>
          ['left', 'right'].includes(p?.side) &&
          ['expand', 'collapse'].includes(p?.action) &&
          Array.isArray(p.frames),
      );
    const choices = valid.map((f) => f.summary.name);
    if (hasPanes) choices.push('panes');
    if (!choices.length) {
      root.innerHTML =
        '<div class="empty"><strong>No frame recording loaded</strong>Capture a trace with npm run frames in lab/suites/browser, then refresh.</div>';
      return;
    }
    if (!choices.includes(active)) active = choices[0];
    const tabs = choices
      .map(
        (k) =>
          `<button data-view="${k}" aria-pressed="${k === active}" class="${k === active ? 'selected' : ''}">${labels[k] || 'Sidebars'}</button>`,
      )
      .join('');
    root.innerHTML = `<div class="panel"><div class="sectionHead"><h2>Frame inspector</h2><div class="spacer"></div><span class="eyebrow">Recorded · local</span></div><div class="tabs">${tabs}</div><div class="evidenceBody"></div></div>`;
    for (const btn of root.querySelectorAll('[data-view]'))
      btn.onclick = () => {
        active = btn.dataset.view;
        index = 0;
        render(root, frames, panes);
      };
    const body = root.querySelector('.evidenceBody');
    if (active === 'panes') {
      const rows = [];
      for (const side of ['left', 'right'])
        for (const action of ['expand', 'collapse']) {
          const list = panes.filter((p) => p.side === side && p.action === action);
          if (!list.length) continue;
          const values = list
            .map((p) => p.ms)
            .filter(Number.isFinite)
            .sort((a, b) => a - b);
          rows.push({
            label: side + ' ' + action,
            median: values[Math.ceil(values.length * 0.5) - 1],
            count: values.length,
            total: list.length,
          });
        }
      const max = Math.max(1, ...rows.map((r) => r.median || 0));
      body.innerHTML =
        '<div class="axis"><span>Click to settled pixels</span><span>Median</span></div>' +
        rows
          .map(
            (r) =>
              `<div class="barrow"><span>${r.label}</span><span class="track"><span class="fill" style="width:${((r.median || 0) * 100) / max}%"></span></span><span class="num">${ms(r.median)}</span></div>`,
          )
          .join('') +
        `<p class="hint">${rows.reduce((a, b) => a + b.count, 0)} of ${panes.length} clicks settled. Both page markers and the canvas must stay aligned until the end of each recording.</p>`;
      return;
    }
    const { summary: s, rows } = valid.find((f) => f.summary.name === active);
    const animated = active === 'animation';
    const value = (r) => (animated ? r.lag : r.visible);
    const max = Math.max(1, ...rows.map((r) => value(r) || 0));
    const fmt = (n) => (Number.isFinite(n) ? n : '—');
    body.innerHTML = `<div class="row legend"><span><b>${fmt(s.delivery)}%</b> exact delivery</span><span><b>${fmt(s.exact)} / ${fmt(s.source)}</b> source frames</span><span><b>${ms(s.lagP95)}</b> p95 stream delay</span><span>${s.pass ? 'Passed' : 'Failed'} frame checks</span></div>
 <div class="axis"><span>${animated ? 'Display to viewer' : 'Input to viewer'}</span><span>Max ${ms(max)}</span></div><div class="trace">${rows.map((r, i) => `<button tabindex="-1" data-frame="${i}" class="${r.equal === true ? '' : 'missing'}" style="height:${Number.isFinite(value(r)) ? Math.max(1, (value(r) * 100) / max) : 100}%" title="Frame ${i + 1} · ${ms(value(r))}" aria-label="Frame ${i + 1}"></button>`).join('')}</div>
 <div class="row"><button class="play">Play</button><strong class="num readout"></strong><div class="spacer"></div><span class="metrics"></span></div>
 <input aria-label="Recorded frame" type="range" class="framebar" min="1" max="${rows.length}" value="1">
 <div class="hint">Sampled regions from the recorded fixture. Stripes mark missing or different pixels. Playback steps through measurements at 10 frames per second.</div>`;
    const slider = body.querySelector('input'),
      play = body.querySelector('.play'),
      bars = body.querySelectorAll('[data-frame]');
    function choose(i) {
      index = i;
      slider.value = i + 1;
      bars.forEach((b, k) => b.classList.toggle('marked', k === i));
      const r = rows[i];
      body.querySelector('.readout').textContent = 'Frame ' + (i + 1) + ' / ' + rows.length;
      const metrics = animated
        ? 'Frame gap ' + ms(r.gap)
        : 'Native ' + ms(r.native) + ' · VM ' + ms(r.source) + ' · Viewer ' + ms(r.visible);
      body.querySelector('.metrics').textContent =
        metrics + ' · ' + (r.equal === true ? 'Exact' : r.equal === false ? 'Different' : 'Unpaired');
    }
    function stop() {
      clearInterval(playing);
      playing = null;
      play.textContent = 'Play';
    }
    play.onclick = () => {
      if (play.textContent === 'Pause') return stop();
      if (index === rows.length - 1) choose(0);
      play.textContent = 'Pause';
      playing = setInterval(() => {
        if (!root.isConnected || index >= rows.length - 1) return stop();
        choose(index + 1);
      }, 100);
    };
    slider.oninput = () => {
      stop();
      choose(Number(slider.value) - 1);
    };
    bars.forEach(
      (b, i) =>
        (b.onclick = () => {
          stop();
          choose(i);
        }),
    );
    choose(Math.min(index, rows.length - 1));
  }
  window.labEvidence = render;
})();
