// "For you": recommendations for this visitor, computed in the browser.
// Reading time and clicks on each tagged part of the page ([data-rec]) feed a naive Bayes
// estimate of what the visitor is here for. Unread parts are ranked by that estimate and,
// when config.js points at a trends database, blended with "readers of X also read Y"
// (cosine similarity across visitors) and recent trending counts.
(() => {
  const button = document.getElementById('recs-toggle');
  const panel = document.getElementById('recs-panel');
  if (!button || !panel) return;

  const INTENTS = ['Research', 'Engineering', 'Mathematics', 'Arts', 'Community'];
  const INTENT_IDS = ['research', 'engineering', 'math', 'arts', 'community'];
  // Each part of the page: its title in suggestions, and its affinity (0–3) to each intent above
  const ITEMS = {
    'paper':            ['Spline actions paper (CVPR 2027 submission)', [3, 1, 1, 0, 0]],
    'zoox':             ['Zoox · machine learning engineering', [1, 3, 0, 0, 0]],
    'apollo':           ['APOLLO Lab · VLA research', [3, 2, 1, 0, 0]],
    'gan':              ['Generative video with Prof. Chuang Gan', [3, 1, 0, 1, 0]],
    'sail':             ['BU SAIL · retrieval-augmented generation', [2, 3, 0, 0, 0]],
    'massrobotics':     ['MassRobotics × Mitsubishi Electric', [1, 3, 0, 0, 1]],
    'panorama':         ['Panorama Holdings · market research', [0, 1, 1, 0, 2]],
    'treasury':         ['Treasury Portal', [0, 3, 0, 0, 2]],
    'toolkit':          ['VLA B-spline analysis toolkit', [3, 2, 1, 0, 0]],
    'dubbing':          ['Voice-cloning dubbing pipeline', [2, 2, 0, 1, 0]],
    'poseidon':         ['Poseidon Bot', [1, 3, 0, 0, 0]],
    'demo-fold':        ['Fold & cut demo', [0, 1, 2, 3, 0]],
    'demo-spline':      ['B-spline playground', [2, 1, 3, 0, 0]],
    'courses':          ['Yale coursework', [1, 1, 3, 0, 1]],
    'directed-studies': ['Directed Studies', [0, 0, 0, 2, 3]],
    'mitx':             ['MITx MicroMasters in economics and policy', [1, 0, 1, 0, 3]],
    'competitions':     ['Math and computing competitions', [1, 1, 3, 0, 0]],
    'awards':           ['Other awards', [0, 0, 1, 1, 2]],
    'paper-cutting':    ['Chinese paper cutting', [0, 0, 1, 3, 1]],
    'music':            ['Music and performance', [0, 0, 0, 3, 1]],
    'service':          ['Leadership and service', [0, 1, 0, 0, 3]],
  };

  const STORE = 'recs-v1';
  const UNIT = 10;            // seconds of reading per unit of evidence
  const SEEN = 2.5;           // units after which a part counts as read
  const CAP = 12;             // most units one part can contribute
  const TEMPER = .3;          // softens naive Bayes overconfidence
  const ALPHA = .25;          // likelihood smoothing
  const HALF_LIFE_DAYS = 14;  // older reading counts for less

  const trends = window.SITE_TRENDS || {};
  const trendsOn = Boolean(trends.url && trends.key);
  const privacySignal = navigator.globalPrivacyControl === true || navigator.doNotTrack === '1';

  const ids = Object.keys(ITEMS);
  const logLik = INTENTS.map((_, c) => {
    const total = ids.reduce((s, id) => s + ITEMS[id][1][c] + ALPHA, 0);
    return Object.fromEntries(ids.map(id => [id, Math.log((ITEMS[id][1][c] + ALPHA) / total)]));
  });

  let units = {}, sent = new Set(), sharing = true, visitor = '', stats = null, lastSave = 0, shownKey = '';

  // ---------- Storage (per visitor, in this browser only) ----------
  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (!saved) return;
      const decay = 0.5 ** ((Date.now() - saved.t) / 864e5 / HALF_LIFE_DAYS);
      for (const [id, u] of Object.entries(saved.units || {})) if (ITEMS[id]) units[id] = u * decay;
      sent = new Set(saved.sent || []);
      sharing = saved.sharing !== false;
      visitor = saved.visitor || '';
    } catch {}
  }
  function save(force) {
    if (!force && Date.now() - lastSave < 5000) return;
    lastSave = Date.now();
    try { localStorage.setItem(STORE, JSON.stringify({ t: Date.now(), units, sent: [...sent], sharing, visitor })); } catch {}
  }

  // ---------- Model ----------
  // Prior: uniform, nudged by a tailored link (?for=research) or by where the visitor came from
  const prior = (() => {
    const p = INTENTS.map(() => 1);
    const want = INTENT_IDS.indexOf(new URLSearchParams(location.search).get('for'));
    if (want >= 0) p[want] = 6;
    let host = '';
    try { host = new URL(document.referrer).hostname; } catch {}
    const hint = [
      [/linkedin\.|indeed\.|joinhandshake\./, 'engineering'],
      [/github\./, 'engineering'],
      [/scholar\.google\.|arxiv\.|openreview\.|semanticscholar\./, 'research'],
      [/yale\.edu$|yaleunion\./, 'community'],
    ].find(([re]) => re.test(host));
    if (hint) p[INTENT_IDS.indexOf(hint[1])] *= 2.5;
    const sum = p.reduce((a, b) => a + b);
    return p.map(x => x / sum);
  })();

  // P(intent | reading) ∝ P(intent) · Π P(part | intent)^(TEMPER · units)
  function posterior() {
    const logp = prior.map(Math.log);
    for (const [id, u] of Object.entries(units)) logp.forEach((_, c) => { logp[c] += TEMPER * u * logLik[c][id]; });
    const max = Math.max(...logp), e = logp.map(x => Math.exp(x - max)), sum = e.reduce((a, b) => a + b);
    return e.map(x => x / sum);
  }

  const evidence = () => Object.values(units).reduce((a, b) => a + b, 0);

  function recommend(post) {
    const sim = new Map(), heat = {};
    let maxHeat = 0;
    for (const { a, b, sim: s } of stats?.pairs || []) { sim.set(`${a}|${b}`, s); sim.set(`${b}|${a}`, s); }
    for (const { item, heat: h } of stats?.trending || []) { heat[item] = h; maxHeat = Math.max(maxHeat, h); }
    const early = evidence() < SEEN;
    const top = INTENTS[post.indexOf(Math.max(...post))];
    const onScreen = new Set([...visible].map(el => el.dataset.rec)); // already in front of the reader
    return ids.filter(id => (units[id] || 0) < SEEN && !onScreen.has(id)).map(id => {
      const content = post.reduce((s, p, c) => s + p * ITEMS[id][1][c], 0) / 3;
      let cf = 0, because = '';
      for (const [other, u] of Object.entries(units)) {
        const v = (sim.get(`${id}|${other}`) || 0) * Math.min(1, u / SEEN);
        if (v > cf) { cf = v; because = other; }
      }
      const trend = maxHeat ? (heat[id] || 0) / maxHeat : 0;
      const why = because && .8 * cf >= content / 2 ? `Readers of ${ITEMS[because][0]} also read`
        : early ? (trend ? 'Popular with visitors' : 'A good place to start')
        : trend > .6 && content < .4 ? 'Trending this month'
        : `Matches your interest in ${top}`;
      return { id, why, score: content + .8 * cf + .25 * trend };
    }).sort((x, y) => y.score - x.score).slice(0, 3);
  }

  // ---------- Cross-visitor trends (only when config.js is filled in) ----------
  const headers = extra => ({
    apikey: trends.key,
    'Content-Type': 'application/json',
    ...(trends.key?.startsWith('eyJ') ? { Authorization: `Bearer ${trends.key}` } : {}),
    ...extra,
  });
  const canShare = () => trendsOn && sharing && !privacySignal && location.protocol === 'https:';
  const uuid = () => crypto.randomUUID?.()
    || '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));

  function report(id) {
    if (!canShare() || sent.has(id)) return;
    sent.add(id);
    visitor ||= uuid();
    save(true);
    fetch(`${trends.url}/rest/v1/rec_events`, {
      method: 'POST', keepalive: true,
      headers: headers({ Prefer: 'return=minimal' }),
      body: JSON.stringify({ session: visitor, item: id }),
    }).catch(() => {});
  }

  if (trendsOn) {
    fetch(`${trends.url}/rest/v1/rpc/rec_stats`, { method: 'POST', headers: headers(), body: '{"days":30}' })
      .then(r => (r.ok ? r.json() : null))
      .then(s => { stats = s; update(true); })
      .catch(() => {});
  }

  // ---------- Evidence from reading ----------
  function bump(id, amount) {
    if (!ITEMS[id]) return;
    const before = units[id] || 0;
    units[id] = Math.min(CAP, before + amount);
    if (before < SEEN && units[id] >= SEEN) report(id);
  }

  const visible = new Set();
  const watcher = new IntersectionObserver(entries => {
    for (const e of entries) {
      const enough = e.intersectionRatio >= .5 || e.intersectionRect.height >= innerHeight * .4;
      enough ? visible.add(e.target) : visible.delete(e.target);
    }
  }, { threshold: [0, .25, .5, .75, 1] });
  document.querySelectorAll('[data-rec]').forEach(el => watcher.observe(el));

  // Reading only counts while the tab is visible and someone has interacted in the last 30 s
  let lastInput = performance.now();
  for (const type of ['scroll', 'pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) {
    addEventListener(type, () => { lastInput = performance.now(); }, { passive: true });
  }
  // Each second of reading is shared among the visible parts by how much of the screen each fills,
  // weighted toward the one nearest the middle, where the reader is most likely looking.
  setInterval(() => {
    if (document.hidden || performance.now() - lastInput > 30000 || !visible.size) return;
    const mid = innerHeight / 2;
    const weights = [...visible].map(el => {
      const r = el.getBoundingClientRect();
      const top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
      const near = 1 - Math.min(1, Math.abs((top + bottom) / 2 - mid) / mid);
      return [el, Math.max(0, bottom - top) * (.2 + near * near)];
    });
    const total = weights.reduce((s, [, w]) => s + w, 0);
    if (!total) return;
    for (const [el, w] of weights) bump(el.dataset.rec, w / total / UNIT);
    update();
  }, 1000);

  // Clicking links or controls inside a part is a strong signal; so is using a demo
  let lastDemo = 0;
  document.addEventListener('click', e => {
    const part = e.target.closest?.('[data-rec]');
    if (part && e.target.closest('a, button, input')) { bump(part.dataset.rec, 1.5); update(); }
  });
  document.addEventListener('pointerdown', e => {
    const part = e.target.closest?.('[data-rec]');
    if (!part || !e.target.closest('canvas, svg') || performance.now() - lastDemo < 1500) return;
    lastDemo = performance.now();
    bump(part.dataset.rec, 1);
  });

  // ---------- Panel ----------
  const list = document.getElementById('recs-list');
  const bars = document.getElementById('recs-intents');
  const trendLine = document.getElementById('recs-trend');
  const shareRow = document.getElementById('recs-share-row');
  const shareBox = document.getElementById('recs-share');
  const closeButton = document.getElementById('recs-close');

  bars.innerHTML = INTENTS.map(name =>
    `<li><span>${name}</span><span class="recs-bar"><span></span></span><span class="recs-pct"></span></li>`).join('');

  function render() {
    const post = posterior();
    [...bars.children].forEach((li, c) => {
      li.querySelector('.recs-bar span').style.width = `${(post[c] * 100).toFixed(1)}%`;
      li.lastElementChild.textContent = `${Math.round(post[c] * 100)}%`;
    });
    // Rebuild the list only when it changes, so a suggestion never moves under the pointer
    const recs = recommend(post);
    const key = recs.map(r => r.id + r.why).join();
    if (key !== shownKey) {
      shownKey = key;
      list.replaceChildren(...recs.map(r => {
        const li = document.createElement('li');
        const go = document.createElement('button');
        go.type = 'button';
        go.dataset.go = r.id;
        const why = document.createElement('span');
        why.className = 'recs-why';
        why.textContent = r.why;
        const title = document.createElement('span');
        title.className = 'recs-title';
        title.textContent = ITEMS[r.id][0];
        go.append(why, title);
        li.append(go);
        return li;
      }));
      if (!recs.length) list.innerHTML = '<li class="recs-empty">You have read every part of this page.</li>';
    }
    const hot = (stats?.trending || []).filter(t => ITEMS[t.item]).slice(0, 3);
    trendLine.hidden = !hot.length;
    if (hot.length) trendLine.textContent = `Trending: ${hot.map(t => ITEMS[t.item][0]).join(' · ')} (${stats.visitors} visitors, 30 days)`;
  }

  function update(now) {
    if (button.hidden && evidence() >= 1) button.hidden = false;
    if (!panel.hidden || now) render();
    save();
  }

  function open() {
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    render();
    closeButton.focus();
  }
  function close() {
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    button.focus({ preventScroll: true });
  }
  button.addEventListener('click', open);
  closeButton.addEventListener('click', close);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden) close(); });

  list.addEventListener('click', e => {
    const id = e.target.closest('[data-go]')?.dataset.go;
    const target = id && document.querySelector(`[data-rec="${id}"]`);
    if (!target) return;
    if (matchMedia('(max-width: 560px)').matches) close();
    target.scrollIntoView({ block: 'center' });
    target.classList.remove('rec-flash');
    void target.offsetWidth; // restart the highlight
    target.classList.add('rec-flash');
    target.addEventListener('animationend', () => target.classList.remove('rec-flash'), { once: true });
  });

  document.getElementById('recs-reset').addEventListener('click', () => {
    units = {};
    sent = new Set();
    visitor = '';
    shownKey = '';
    save(true);
    render();
  });

  shareRow.hidden = !trendsOn || privacySignal;
  shareBox.checked = sharing;
  shareBox.addEventListener('change', () => { sharing = shareBox.checked; save(true); });

  load();
  update(true);
})();
