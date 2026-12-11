// "For you": recommendations for this visitor, computed in the browser.
//
// 1. Engagement. Reading time on each tagged part ([data-rec]) is divided by how long that part
//    takes to read, and interactions by how many it invites, then squashed into [0, 1]. A part that
//    simply takes more clicking (the demos) therefore can't outweigh careful reading, and demo play
//    counts as weaker evidence of intent.
// 2. Interest. A single-document LDA fitted by EM: the visitor's interest mixture θ over five
//    audiences has a Dirichlet prior (tilted by tailored links and the referrer), and each part read
//    is explained by the audiences likely to read it. Recent reading weighs more.
// 3. Ranking. Lift of each unread part under θ, plus "related to what you just read", cross-visitor
//    co-reading and trends (when config.js is filled in), minus similarity to parts skimmed past.
//    The final three are diversified with maximal marginal relevance.
(() => {
  const button = document.getElementById('recs-toggle');
  const panel = document.getElementById('recs-panel');
  if (!button || !panel) return;

  const INTENTS = ['Research', 'Engineering', 'Mathematics', 'Arts', 'Community'];
  const INTENT_IDS = ['research', 'engineering', 'math', 'arts', 'community'];
  const DEMO = { informative: .4, seconds: 90, interactions: 20 };
  // Each part: its title in suggestions, its affinity (0–3) to each audience above, and for demos,
  // how much engagement to expect and how much it says about intent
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
    'demo-fold':        ['Fold & cut demo', [0, 1, 2, 3, 0], DEMO],
    'demo-spline':      ['B-spline playground', [2, 1, 3, 0, 0], DEMO],
    'courses':          ['Yale coursework', [1, 1, 3, 0, 1]],
    'directed-studies': ['Directed Studies', [0, 0, 0, 2, 3]],
    'mitx':             ['MITx MicroMasters in economics and policy', [1, 0, 1, 0, 3]],
    'competitions':     ['Math and computing competitions', [1, 1, 3, 0, 0]],
    'awards':           ['Other awards', [0, 0, 1, 1, 2]],
    'paper-cutting':    ['Chinese paper cutting', [0, 0, 1, 3, 1]],
    'music':            ['Music and performance', [0, 0, 0, 3, 1]],
    'service':          ['Leadership and service', [0, 1, 0, 0, 3]],
  };
  const FEATURED = ['paper', 'apollo', 'demo-spline', 'treasury']; // shown first to a brand-new visitor

  const STORE = 'recs-v2';
  const WPM = 230;             // reading speed used to estimate each part's reading time
  const READ = .5;             // engagement at which a part counts as read
  const NOTICED = .15;         // engagement at which a part counts as looked at
  const SKIM_MS = 1500;        // on screen for less than this, then gone: skimmed past
  const HALF_LIFE_DAYS = 14;   // reading from earlier visits fades
  const RECENT_MIN = 8;        // minutes over which "what they're reading now" fades to half weight
  const ALPHA = .4;            // Dirichlet pseudo-count per audience
  const KAPPA = 2;             // pseudo-counts contributed by one fully read part
  const EM_STEPS = 30;
  const MMR_LAMBDA = .7;       // relevance vs. variety among the three suggestions
  const MIN_VISITORS = 5;      // ignore site-wide stats until they reflect more than a handful of people

  const trends = window.SITE_TRENDS || {};
  const trendsOn = Boolean(trends.url && trends.key);
  const privacySignal = navigator.globalPrivacyControl === true || navigator.doNotTrack === '1';

  const ids = Object.keys(ITEMS);
  const title = id => ITEMS[id][0];
  const affinity = id => ITEMS[id][1];
  // φ[c][id] = P(part | audience), smoothed
  const phi = INTENTS.map((_, c) => {
    const total = ids.reduce((s, id) => s + affinity(id)[c] + .25, 0);
    return Object.fromEntries(ids.map(id => [id, (affinity(id)[c] + .25) / total]));
  });
  const baseline = Object.fromEntries(ids.map(id => [id, phi.reduce((s, ph) => s + ph[id], 0) / INTENTS.length]));
  // Content similarity between parts: cosine of their audience profiles
  const norm = v => Math.hypot(...v) || 1;
  const sim = (a, b) => affinity(a).reduce((s, x, c) => s + x * affinity(b)[c], 0) / (norm(affinity(a)) * norm(affinity(b)));

  // Expected effort per part: reading time from its word count; demos invite play instead
  const expected = {};
  document.querySelectorAll('[data-rec]').forEach(el => {
    const id = el.dataset.rec;
    if (!ITEMS[id]) return;
    const opts = ITEMS[id][2] || {};
    const words = el.innerText.trim().split(/\s+/).length;
    expected[id] = { seconds: opts.seconds || Math.max(8, words / WPM * 60), acts: opts.interactions || 1 };
  });

  let parts = {}, sent = new Set(), sharing = true, visitor = '', stats = null, lastSave = 0, shownKey = '';
  const part = id => (parts[id] ||= { dwell: 0, acts: 0, skips: 0, last: 0 });

  // ---------- Storage (per visitor, in this browser only) ----------
  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (!saved) return;
      const decay = 0.5 ** ((Date.now() - saved.t) / 864e5 / HALF_LIFE_DAYS);
      for (const [id, p] of Object.entries(saved.parts || {})) {
        if (ITEMS[id]) parts[id] = { dwell: p.dwell * decay, acts: p.acts * decay, skips: p.skips * decay, last: p.last };
      }
      sent = new Set(saved.sent || []);
      sharing = saved.sharing !== false;
      visitor = saved.visitor || '';
    } catch {}
  }
  function save(force) {
    if (!force && Date.now() - lastSave < 5000) return;
    lastSave = Date.now();
    try { localStorage.setItem(STORE, JSON.stringify({ t: Date.now(), parts, sent: [...sent], sharing, visitor })); } catch {}
  }

  // ---------- 1. Engagement ----------
  function engagement(id) {
    const p = parts[id], e = expected[id];
    if (!p || !e) return 0;
    return 1 - Math.exp(-(p.dwell / e.seconds + .5 * p.acts / e.acts));
  }

  // ---------- 2. Interest ----------
  // Dirichlet prior over audiences, tilted by a tailored link (?for=research) or the referrer
  const alpha = (() => {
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
    return p.map(x => x / sum * ALPHA * INTENTS.length);
  })();

  // EM for θ: responsibilities r_ic ∝ θ_c φ_c(i); then θ_c ∝ α_c + Σ_i w_i r_ic
  function interest() {
    const now = Date.now();
    const observed = [];
    for (const id of ids) {
      const s = engagement(id);
      if (s < .02 || (parts[id].skips >= .5 && s < NOTICED)) continue; // skimmed past is not interest
      const recency = .5 + .5 * Math.exp(-(now - parts[id].last) / 6e4 / RECENT_MIN);
      observed.push([id, KAPPA * s * (ITEMS[id][2]?.informative ?? 1) * recency]);
    }
    const total0 = alpha.reduce((a, b) => a + b);
    let theta = alpha.map(a => a / total0);
    for (let step = 0; step < EM_STEPS && observed.length; step++) {
      const mass = alpha.slice();
      for (const [id, w] of observed) {
        const r = theta.map((t, c) => t * phi[c][id]);
        const z = r.reduce((a, b) => a + b);
        r.forEach((v, c) => { mass[c] += w * v / z; });
      }
      const total = mass.reduce((a, b) => a + b);
      theta = mass.map(m => m / total);
    }
    return { theta, evidence: observed.reduce((s, [, w]) => s + w, 0) };
  }

  // ---------- 3. Ranking ----------
  function recommend({ theta, evidence }) {
    const coRead = new Map(), heat = {};
    let maxHeat = 0;
    for (const { a, b, sim: s } of stats?.pairs || []) { coRead.set(`${a}|${b}`, s); coRead.set(`${b}|${a}`, s); }
    for (const { item, heat: h } of stats?.trending || []) { heat[item] = h; maxHeat = Math.max(maxHeat, h); }

    const early = evidence < .5;
    const engaged = ids.filter(id => engagement(id) >= NOTICED);
    const lastRead = engaged.slice().sort((a, b) => parts[b].last - parts[a].last)[0];
    const skimmed = ids.filter(id => parts[id]?.skips >= .5 && engagement(id) < NOTICED);
    const onScreen = new Set([...visible].map(el => el.dataset.rec)); // already in front of the reader

    const candidates = ids.filter(id => engagement(id) < NOTICED && !onScreen.has(id)).map(id => {
      const lift = theta.reduce((s, t, c) => s + t * phi[c][id], 0) / baseline[id];
      const related = lastRead ? sim(id, lastRead) * Math.min(1, engagement(lastRead) / READ) : 0;
      let cf = 0, because = '';
      for (const k of engaged) {
        const v = (coRead.get(`${id}|${k}`) || 0) * Math.min(1, engagement(k) / READ);
        if (v > cf) { cf = v; because = k; }
      }
      const trend = maxHeat ? (heat[id] || 0) / maxHeat : 0;
      const skim = skimmed.reduce((m, k) => Math.max(m, sim(id, k) * Math.min(1, parts[k].skips / 2)), 0);
      const passed = Math.min(1, parts[id]?.skips || 0); // seen and scrolled past: a last resort, not a suggestion
      return { id, lift, related, cf, because, trend, skim, passed };
    });
    const maxLift = Math.max(1e-9, ...candidates.map(c => c.lift));
    for (const c of candidates) {
      c.rel = c.lift / maxLift;
      c.score = c.rel + .35 * c.related + .8 * c.cf + .25 * c.trend - .35 * c.skim - c.passed
        + (early && FEATURED.includes(c.id) ? .15 : 0);
    }

    // Maximal marginal relevance: each pick trades its score against similarity to earlier picks
    const picked = [];
    while (picked.length < 3 && candidates.length) {
      let best = 0, bestValue = -Infinity;
      candidates.forEach((c, i) => {
        const redundancy = picked.reduce((m, p) => Math.max(m, sim(c.id, p.id)), 0);
        const value = MMR_LAMBDA * c.score - (1 - MMR_LAMBDA) * redundancy;
        if (value > bestValue) { bestValue = value; best = i; }
      });
      picked.push(candidates.splice(best, 1)[0]);
    }

    const top = INTENTS[theta.indexOf(Math.max(...theta))];
    return picked.map(c => {
      const why = c.because && .8 * c.cf >= .5 * c.rel ? `Readers of ${title(c.because)} also read`
        : early ? (c.trend ? 'Popular with visitors' : 'A good place to start')
        : lastRead && c.related > .8 && .35 * c.related >= .3 * c.rel ? `Related to ${title(lastRead)}`
        : c.trend > .6 && c.rel < .5 ? 'Trending this month'
        : `Matches your interest in ${top}`;
      return { id: c.id, why };
    });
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
      .then(s => { stats = s?.visitors >= MIN_VISITORS ? s : null; update(true); })
      .catch(() => {});
  }

  // ---------- Evidence from the page ----------
  function record(id, change) {
    if (!ITEMS[id]) return;
    const before = engagement(id);
    change(part(id));
    parts[id].last = Date.now();
    if (before < READ && engagement(id) >= READ) report(id);
  }

  // Parts on screen; a part that comes and goes within SKIM_MS while the visitor scrolls was skimmed past
  const visible = new Set(), shownAt = new Map();
  let ignoreSkimsUntil = 0;
  const watcher = new IntersectionObserver(entries => {
    const now = performance.now();
    for (const e of entries) {
      const enough = e.intersectionRatio >= .5 || e.intersectionRect.height >= innerHeight * .4;
      if (enough && !visible.has(e.target)) { visible.add(e.target); shownAt.set(e.target, now); }
      if (!enough && visible.delete(e.target)) {
        const id = e.target.dataset.rec;
        if (now - shownAt.get(e.target) < SKIM_MS && now > ignoreSkimsUntil && engagement(id) < NOTICED) part(id).skips += 1;
      }
    }
  }, { threshold: [0, .25, .5, .75, 1] });
  document.querySelectorAll('[data-rec]').forEach(el => watcher.observe(el));
  // Jumping by link scrolls past parts without anyone choosing to skip them
  document.addEventListener('click', e => { if (e.target.closest?.('a[href^="#"], [data-go]')) ignoreSkimsUntil = performance.now() + 2000; }, true);

  // Reading counts only while the tab is visible and someone has interacted in the last 30 s.
  // Each second is shared among visible parts by how much of the screen each fills, weighted
  // toward the one nearest the middle, where the reader is most likely looking.
  let lastInput = performance.now();
  for (const type of ['scroll', 'pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) {
    addEventListener(type, () => { lastInput = performance.now(); }, { passive: true });
  }
  setInterval(() => {
    if (document.hidden || performance.now() - lastInput > 30000 || !visible.size) return;
    const mid = innerHeight / 2;
    const weights = [...visible].map(el => {
      const r = el.getBoundingClientRect();
      const top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
      const near = 1 - Math.min(1, Math.abs((top + bottom) / 2 - mid) / mid);
      return [el.dataset.rec, Math.max(0, bottom - top) * (.2 + near * near)];
    });
    const total = weights.reduce((s, [, w]) => s + w, 0);
    if (!total) return;
    for (const [id, w] of weights) record(id, p => { p.dwell += w / total; });
    update();
  }, 1000);

  // Clicking links or controls inside a part, or working a demo, counts as an interaction
  let lastDemo = 0;
  document.addEventListener('click', e => {
    const id = e.target.closest?.('[data-rec]')?.dataset.rec;
    if (id && e.target.closest('a, button, input')) { record(id, p => { p.acts += 1; }); update(); }
  });
  document.addEventListener('pointerdown', e => {
    const id = e.target.closest?.('[data-rec]')?.dataset.rec;
    if (!id || !e.target.closest('canvas, svg') || performance.now() - lastDemo < 800) return;
    lastDemo = performance.now();
    record(id, p => { p.acts += 1; });
  });

  // ---------- Panel ----------
  const list = document.getElementById('recs-list');
  const bars = document.getElementById('recs-intents');
  const basis = document.getElementById('recs-basis');
  const trendLine = document.getElementById('recs-trend');
  const shareRow = document.getElementById('recs-share-row');
  const shareBox = document.getElementById('recs-share');
  const closeButton = document.getElementById('recs-close');

  bars.innerHTML = INTENTS.map(name =>
    `<li><span>${name}</span><span class="recs-bar"><span></span></span><span class="recs-pct"></span></li>`).join('');

  function render() {
    const model = interest();
    [...bars.children].forEach((li, c) => {
      li.querySelector('.recs-bar span').style.width = `${(model.theta[c] * 100).toFixed(1)}%`;
      li.lastElementChild.textContent = `${Math.round(model.theta[c] * 100)}%`;
    });
    const read = ids.filter(id => engagement(id) >= NOTICED).length;
    const skimmed = ids.filter(id => parts[id]?.skips >= .5 && engagement(id) < NOTICED).length;
    basis.textContent = read
      ? `Based on ${read} part${read > 1 ? 's' : ''} read${skimmed ? ` · ${skimmed} skimmed past` : ''}`
      : 'Suggestions adapt as you read.';

    // Rebuild the list only when it changes, so a suggestion never moves under the pointer
    const recs = recommend(model);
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
        const name = document.createElement('span');
        name.className = 'recs-title';
        name.textContent = title(r.id);
        go.append(why, name);
        li.append(go);
        return li;
      }));
      if (!recs.length) list.innerHTML = '<li class="recs-empty">You have seen every part of this page.</li>';
    }
    const hot = (stats?.trending || []).filter(t => ITEMS[t.item]).slice(0, 3);
    trendLine.hidden = !hot.length;
    if (hot.length) trendLine.textContent = `Trending: ${hot.map(t => title(t.item)).join(' · ')} (${stats.visitors} visitors, 30 days)`;
  }

  function update(now) {
    if (button.hidden && ids.some(id => engagement(id) >= NOTICED)) button.hidden = false;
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
    parts = {};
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
