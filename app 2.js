/* Crash & Boom Lab — app. Connects straight from the browser to Deriv's public
   market-data WebSocket, stores ticks on the device (IndexedDB), and runs the
   analytics in core.js on that real data only. */
'use strict';
{
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (x, d = 2) => (x == null || !isFinite(x)) ? '–' : (+x).toFixed(d);
const pct = x => (x == null || !isFinite(x)) ? '–' : (x * 100).toFixed(1) + '%';
const ts = e => e ? new Date(e * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '–';
const ENDPOINTS = { current: 'wss://api.derivws.com/trading/v1/options/ws/public', legacy: id => `wss://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(id || '1089')}` };
const MEM_CAP = 300000, PAGE = 5000;

function load(k, d) { try { const v = JSON.parse(localStorage.getItem('cbl.' + k)); return v ?? d; } catch { return d; } }
function save(k, v) { try { localStorage.setItem('cbl.' + k, JSON.stringify(v)); } catch { } }
const S = Object.assign({ endpoint: 'auto', appId: '1089', selected: [], backfillPages: 10, unvalidated: false, notify: { sig: true, strong: false, vol: false, conn: true } }, load('settings', {}));
if (S.notify.lvl == null) S.notify.lvl = true;
for (const k of ['lvNear', 'lvBreak', 'lvSq']) if (S.notify[k] == null) S.notify[k] = k !== 'lvNear';
if (!Array.isArray(S.alertSyms)) S.alertSyms = null; // null = all monitored markets
S.lv = Object.assign({ minT: 3, tol: 0.25 }, S.lv || {});
const saveS = () => save('settings', S);

const logLines = [];
function log(m) { logLines.unshift(new Date().toLocaleTimeString() + '  ' + m); logLines.length = Math.min(logLines.length, 80); const el = $('#log'); if (el) el.textContent = logLines.join('\n'); }
function toast(m) { const d = document.createElement('div'); d.textContent = m; $('#toast').appendChild(d); setTimeout(() => d.remove(), 5000); }
// Once the daily loss limit or profit target is hit, the app goes quiet until tomorrow.
function dayLocked() {
  try {
    const d = load('day', null), r = load('risk', {}); if (!d || d.date !== new Date().toDateString()) return false;
    const start = d.start || +r.rBal || 0, pnl = d.trades.reduce((a, t) => a + t.v, 0);
    const lossCap = start * (+r.dLoss || 6) / 100, winCap = start * (+r.dWin || 20) / 100;
    return (lossCap > 0 && -pnl >= lossCap) || (winCap > 0 && pnl >= winCap);
  } catch { return false; }
}
async function notify(kind, title, body) {
  if (!S.notify[kind]) return;
  if ((kind === 'sig' || kind === 'lvl') && dayLocked()) return; // off means fully off: no pop-up in the app either
  toast(title + ' — ' + body);
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
    if (reg) reg.showNotification(title, { body, tag: kind + title }); else new Notification(title, { body });
  } catch { }
}

// ---------------- IndexedDB ----------------
const DB = {
  db: null,
  async open() {
    try {
      this.db = await new Promise((res, rej) => {
        const r = indexedDB.open('cblab', 1);
        r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('ticks', { keyPath: ['s', 't'] }); d.createObjectStore('signals', { keyPath: 'id' }); d.createObjectStore('kv'); };
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
    } catch (e) { this.db = null; log('Device storage unavailable — data kept in memory only.'); }
  },
  req(store, mode, fn) {
    if (!this.db) return Promise.resolve(null);
    return new Promise(res => { try { const tx = this.db.transaction(store, mode); const r = fn(tx.objectStore(store)); tx.oncomplete = () => res(r && r.result); tx.onerror = () => res(null); tx.onabort = () => res(null); } catch { res(null); } });
  },
  putTicks(s, P, T) { return this.req('ticks', 'readwrite', st => { for (let i = 0; i < P.length; i++) st.put({ s, t: T[i], q: P[i] }); }); },
  async getTicks(s) { const a = await this.req('ticks', 'readonly', st => st.getAll(IDBKeyRange.bound([s, 0], [s, 1e11]))) || []; return { P: a.map(x => x.q), T: a.map(x => x.t) }; },
  delTicks(s) { return this.req('ticks', 'readwrite', st => st.delete(IDBKeyRange.bound([s, 0], [s, 1e11]))); },
  putSig(x) { return this.req('signals', 'readwrite', st => st.put(x)); },
  async sigs() { return (await this.req('signals', 'readonly', st => st.getAll())) || []; },
  kvSet(k, v) { return this.req('kv', 'readwrite', st => st.put(v, k)); },
  async kvGet(k) { return this.req('kv', 'readonly', st => st.get(k)); }
};

// ---------------- in-memory tick store ----------------
const Store = {
  d: {},
  get(s) { return this.d[s] ||= { P: [], T: [], pending: [], gaps: 0, earliestReached: false, lastTickAt: 0 }; },
  merge(s, P, T) {
    const x = this.get(s); if (!P.length) return 0;
    const last = x.T.length ? x.T[x.T.length - 1] : -1, first = x.T.length ? x.T[0] : Infinity;
    let added = 0;
    if (T[0] > last) { for (let i = 0; i < P.length; i++) { x.P.push(P[i]); x.T.push(T[i]); } added = P.length; }
    else if (T[T.length - 1] < first) { x.P = P.concat(x.P); x.T = T.concat(x.T); added = P.length; }
    else {
      const m = new Map(); x.T.forEach((t, i) => m.set(t, x.P[i]));
      T.forEach((t, i) => { if (!m.has(t)) { m.set(t, P[i]); added++; } });
      const tt = [...m.keys()].sort((a, b) => a - b); x.T = tt; x.P = tt.map(t => m.get(t));
    }
    if (x.T.length > MEM_CAP) { x.T = x.T.slice(-MEM_CAP); x.P = x.P.slice(-MEM_CAP); }
    return added;
  }
};

// ---------------- Deriv WebSocket client ----------------
const D = {
  ws: null, id: 1, pending: new Map(), queue: [], status: 'offline', retry: 0, mode: '', rt: null, offset: 0,
  setStatus(s) { this.status = s; $('#dot').className = 'dot ' + (s === 'online' ? 'on' : s === 'offline' ? '' : 'wait'); $('#status').textContent = s === 'online' ? (this.mode === 'current' ? 'live · current API' : 'live · legacy v3') : s; },
  async start() {
    const modes = S.endpoint === 'auto' ? (this.forceLegacy ? ['legacy'] : ['current', 'legacy']) : [S.endpoint];
    for (const m of modes) { try { await this.open(m); return true; } catch (e) { log(`Endpoint ${m} failed: ${e.message}`); } }
    this.reconnectLater(); return false;
  },
  open(mode) {
    return new Promise((res, rej) => {
      const url = mode === 'current' ? ENDPOINTS.current : ENDPOINTS.legacy(S.appId);
      this.setStatus('connecting'); let ws;
      try { ws = new WebSocket(url); } catch (e) { return rej(e); }
      const fail = e => { clearTimeout(to); if (this.ws === ws) this.ws = null; try { ws.close(); } catch { } rej(e); };
      const to = setTimeout(() => fail(new Error('timeout')), 9000);
      ws.onmessage = e => { try { this.onMsg(JSON.parse(e.data)); } catch { } };
      ws.onopen = async () => {
        this.ws = ws;
        try {
          const r = await this.send({ time: 1 }, true);
          clearTimeout(to); this.mode = mode; this.retry = 0; this.offset = (r.time || Date.now() / 1000) - Date.now() / 1000;
          this.setStatus('online'); log(`Connected (${mode}) · server clock offset ${fmt(this.offset, 1)}s`);
          clearInterval(this.pingT); this.pingT = setInterval(() => this.send({ ping: 1 }, true).catch(() => { }), 30000);
          res();
        } catch (e) { fail(e); }
      };
      ws.onclose = () => {
        if (this.ws !== ws) return rej(new Error('closed before ready'));
        this.ws = null; clearInterval(this.pingT); this.setStatus('offline');
        for (const [, p] of this.pending) p.rej(new Error('connection closed')); this.pending.clear(); this.queue = [];
        notify('conn', 'Connection lost', 'Reconnecting to Deriv…'); this.reconnectLater();
      };
    });
  },
  reconnectLater() {
    if (this.rt) return;
    const d = Math.min(30000, 1000 * 2 ** this.retry++); this.setStatus('reconnecting');
    this.rt = setTimeout(async () => { this.rt = null; if (await this.start()) App.afterConnect(); }, d);
  },
  send(req, now = false) {
    return new Promise((res, rej) => {
      const id = this.id++, msg = Object.assign({}, req, { req_id: id });
      const t = setTimeout(() => { if (this.pending.delete(id)) rej(new Error('request timeout')); }, 25000);
      this.pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
      if (now) this.raw(msg); else this.queue.push(msg);
    });
  },
  raw(m) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
    else { const p = this.pending.get(m.req_id); if (p) { this.pending.delete(m.req_id); p.rej(new Error('not connected')); } }
  },
  drain() { const m = this.queue.shift(); if (m) this.raw(m); },
  onMsg(m) {
    if (m.msg_type === 'tick' && m.tick && !m.error) App.onTick(m.tick);
    const p = m.req_id != null && this.pending.get(m.req_id);
    if (p) { this.pending.delete(m.req_id); m.error ? p.rej(Object.assign(new Error(m.error.message || 'API error'), { code: m.error.code })) : p.res(m); }
    else if (m.error) log('API error: ' + (m.error.message || m.error.code));
  }
};
setInterval(() => D.drain(), 350); // ~3 requests/second, well inside Deriv limits

// ---------------- market data helpers ----------------
const symOf = x => x.symbol || x.underlying_symbol;
async function fetchTicks(sym, end, start) {
  const req = { ticks_history: sym, end: String(end), count: PAGE, style: 'ticks' };
  if (start) req.start = start;
  const r = await D.send(req);
  const h = r.history || {};
  return { P: (h.prices || []).map(Number), T: (h.times || []).map(Number) };
}
async function fetchCandles(sym, gran, count = 1000) {
  const r = await D.send({ ticks_history: sym, end: 'latest', count, style: 'candles', granularity: gran });
  return (r.candles || []).map(c => ({ time: +c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }));
}

// ---------------- App ----------------
const App = {
  symbols: load('symbols', []),
  val: {}, // validation results "SYM|key" -> result
  live: {}, // per symbol live state for signals
  signals: [],
  async init() {
    // connect to Deriv straight away, in parallel with the rest of start-up
    let stage = 'database', done = false; const connP = D.start().catch(() => false);
    setTimeout(() => { if (!done) window.dispatchEvent(new ErrorEvent('error', { message: 'Start-up is stuck at: ' + stage, filename: 'app.js', lineno: 0 })); }, 20000);
    await DB.open(); stage = 'saved data';
    this.val = (await DB.kvGet('val')) || {};
    const meta = (await DB.kvGet('meta')) || {};
    for (const s in meta) Store.get(s).earliestReached = !!meta[s].earliestReached;
    this.signals = (await DB.sigs()).sort((a, b) => b.t - a.t);
    // each start-up step is guarded: one failing part must never stop the Deriv connection
    const safe = async (name, f) => { try { await f(); } catch (e) { console.error(name, e); window.dispatchEvent(new ErrorEvent('error', { message: name + ': ' + e.message, filename: 'app.js', lineno: 0 })); } };
    stage = 'research'; await safe('Research', () => Res.init()); stage = 'auto-lab'; await safe('Auto-Lab', () => AL.init());
    await safe('Buttons', () => UI.bind()); await safe('Lists', () => UI.fillSelects()); await safe('Settings', () => UI.settings());
    for (const s of S.selected) await safe('Load ' + s, () => this.loadLocal(s));
    await safe('Screens', () => UI.renderAll());
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
    setInterval(() => this.flush(), 2000);
    setInterval(() => this.periodic(), 5000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.resume(); });
    stage = 'connecting'; done = true;
    if (await connP) await this.afterConnect();
  },
  async loadLocal(s) {
    const x = Store.get(s); if (x.T.length) return;
    const { P, T } = await DB.getTicks(s);
    if (P.length) { Store.merge(s, P, T); log(`Loaded ${P.length.toLocaleString()} stored ticks for ${s}`); }
  },
  async afterConnect() {
    try { await this.discover(); } catch (e) {
      if (D.mode === 'current' && S.endpoint === 'auto') {
        // The current API may use a different response schema; fall back to the documented legacy v3 API.
        log('Current API discovery failed (' + e.message + ') — switching to legacy v3');
        D.forceLegacy = true; const w = D.ws; D.ws = null; if (w) { w.onclose = null; try { w.close(); } catch { } }
        try { await D.open('legacy'); await this.discover(); } catch (e2) { log('Legacy discovery failed: ' + e2.message); }
      } else log('Instrument discovery failed: ' + e.message + (this.symbols.length ? ' — using saved list' : ''));
    }
    if (!S.selected.length && this.symbols.length) { S.selected = this.symbols.map(x => x.symbol); saveS(); }
    UI.fillSelects(); UI.settings(); if (UI.tab === 'auto') AL.renderMarkets();
    for (const s of S.selected) await this.loadLocal(s);
    await this.subscribeAll();
    for (const s of S.selected) this.backfill(s).catch(e => log(`Backfill ${s}: ${e.message}`));
    UI.renderAll();
  },
  async discover() {
    const r = await D.send({ active_symbols: 'brief' });
    const raw = (r.active_symbols || []).map(x => ({ symbol: symOf(x), name: x.display_name || x.underlying_symbol_name || symOf(x), pip: x.pip || x.pip_size, open: x.exchange_is_open, market: x.market_display_name || x.market || '', sub: x.submarket_display_name || x.submarket || '' })).filter(x => x.symbol);
    this.all = raw; save('allSymbols', raw.map(({ symbol, name, market, sub }) => ({ symbol, name, market, sub })));
    const extra = raw.filter(x => (S.extra || []).includes(x.symbol) && !Core.kindOf(x.symbol, x.name)).map(x => Object.assign(x, { kind: null, n: 0 }));
    const list = raw.filter(x => Core.kindOf(x.symbol, x.name))
      .map(x => Object.assign(x, { kind: Core.kindOf(x.symbol, x.name), n: +(x.name.match(/\d+/) || [0])[0] }))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.n - b.n || a.name.localeCompare(b.name));
    if (!list.length) throw new Error('no Crash/Boom symbols in response');
    this.symbols = list.concat(extra); save('symbols', this.symbols);
    log(`Discovered ${list.length} Crash/Boom instruments: ${list.map(x => x.symbol).join(', ')}`);
  },
  info(s) { return this.symbols.find(x => x.symbol === s) || { symbol: s, name: s, kind: Core.kindOf(s, '') }; },
  async subscribeAll() {
    try { await D.send({ forget_all: 'ticks' }, true); } catch { }
    for (const s of S.selected) D.send({ ticks: s, subscribe: 1 }, true).catch(e => log(`Subscribe ${s} failed: ${e.message}`));
  },
  async backfill(s) {
    const x = Store.get(s), storedLatest = x.T.length ? x.T[x.T.length - 1] : 0;
    let r = await fetchTicks(s, 'latest'); Store.merge(s, r.P, r.T); DB.putTicks(s, r.P, r.T);
    let pages = 1, earliest = r.T[0];
    const maxPages = storedLatest ? 60 : Math.max(1, S.backfillPages | 0);
    // walk backwards until we meet what we already had (closing the gap), or hit the page budget
    while (r.T.length && pages < maxPages && (storedLatest ? earliest > storedLatest + 1 : true)) {
      r = await fetchTicks(s, earliest - 1); if (!r.T.length) { x.earliestReached = !storedLatest; break; }
      Store.merge(s, r.P, r.T); DB.putTicks(s, r.P, r.T); earliest = r.T[0]; pages++;
    }
    log(`${s}: history synced (${pages} page${pages > 1 ? 's' : ''}), ${x.T.length.toLocaleString()} ticks from ${ts(x.T[0])}`);
    this.saveMeta(); UI.renderAll();
  },
  async loadOlder(s, pages = 4) {
    const x = Store.get(s); if (!x.T.length) return;
    let got = 0;
    for (let i = 0; i < pages; i++) {
      const r = await fetchTicks(s, x.T[0] - 1);
      if (!r.T.length) { x.earliestReached = true; log(`${s}: earliest available history reached (${ts(x.T[0])})`); break; }
      got += Store.merge(s, r.P, r.T); DB.putTicks(s, r.P, r.T);
    }
    if (got) log(`${s}: +${got.toLocaleString()} older ticks, now from ${ts(x.T[0])}`);
    this.saveMeta(); UI.renderAll();
  },
  saveMeta() { const m = {}; for (const s in Store.d) { const x = Store.d[s]; m[s] = { earliest: x.T[0], latest: x.T[x.T.length - 1], count: x.T.length, earliestReached: x.earliestReached }; } DB.kvSet('meta', m); },
  onTick(t) {
    const s = t.symbol || t.underlying_symbol, q = +t.quote, e = +t.epoch;
    if (!s || !isFinite(q) || !isFinite(e)) return;
    const x = Store.get(s), last = x.T.length ? x.T[x.T.length - 1] : 0;
    if (e <= last) return; // duplicate or out-of-order tick
    if (last && e - last > 30) { x.gaps++; log(`${s}: gap of ${e - last}s detected — backfilling`); if (x.lastTickAt) notify('conn', 'Data gap', `${s} missed ${e - last}s of ticks; refilling from history`); this.fillGap(s, last, e); }
    x.P.push(q); x.T.push(e); x.pending.push([q, e]); x.lastTickAt = Date.now();
    if (x.T.length > MEM_CAP + 5000) { x.T = x.T.slice(-MEM_CAP); x.P = x.P.slice(-MEM_CAP); }
    Signals.onTick(s, q, e);
    Plan.onTick(s, q, e); AL.track(s, q);
    UI.onTick(s, q, e);
  },
  async fillGap(s, from, to) {
    try { let end = to - 1; for (let i = 0; i < 20; i++) { const r = await fetchTicks(s, end, from + 1); if (!r.T.length) break; Store.merge(s, r.P, r.T); DB.putTicks(s, r.P, r.T); if (r.T[0] <= from + 1) break; end = r.T[0] - 1; } }
    catch (e) { log(`Gap fill ${s} failed: ${e.message}`); }
  },
  flush() { for (const s in Store.d) { const x = Store.d[s]; if (x.pending.length) { const p = x.pending; x.pending = []; DB.putTicks(s, p.map(a => a[0]), p.map(a => a[1])); } } },
  periodic() {
    for (const s of S.selected) {
      const x = Store.get(s);
      if (D.status === 'online' && x.lastTickAt && Date.now() - x.lastTickAt > 60000) { log(`${s}: no ticks for 60s — resubscribing`); x.lastTickAt = Date.now(); D.send({ ticks: s, subscribe: 1 }, true).catch(() => { }); }
    }
    Signals.refreshThresholds(); UI.periodic();
  },
  resume() { if (!D.ws || D.ws.readyState !== 1) { clearTimeout(D.rt); D.rt = null; D.start().then(ok => ok && this.afterConnect()); } else for (const s of S.selected) this.backfill(s).catch(() => { }); }
};

// ---------------- live signals ----------------
// A strategy produces live signals on a market only if its walk-forward
// out-of-sample grade there is Strong or Moderate (or research mode is on).
// Weak = positive but not statistically distinguishable from zero: not armed.
const Signals = {
  st: {}, // sym -> { thr, age, open: [{...}] }
  refreshThresholds() {
    for (const s of S.selected) {
      const x = Store.get(s); if (x.P.length < 500) continue;
      const k = App.info(s).kind; if (!k) continue; const w = x.P.slice(-20000), d = Core.detectSpikes(w, k, 12);
      const st = this.st[s] ||= { age: -1, open: [] };
      st.thr = d.threshold; st.kind = k; st.medianMove = d.medianMove;
      if (st.age < 0 && d.idx.length) st.age = w.length - 1 - d.idx[d.idx.length - 1];
      st.lastSpikeAge = st.age;
    }
  },
  active(s) {
    const out = [];
    for (const key in Core.STRATS) {
      const v = App.val[s + '|' + key];
      if (v && v.lastParams && ['Strong', 'Moderate'].includes(v.grade) && !((v.benchedUntil || 0) > Date.now())) out.push({ key, params: v.lastParams, grade: v.grade, v });
      else if (S.unvalidated) out.push({ key, params: (v && v.lastParams) || Core.STRATS[key].params, grade: 'Unvalidated', v });
    }
    return out;
  },
  onTick(s, q, e) {
    const st = this.st[s]; if (!st || !st.thr) return;
    const x = Store.get(s), n = x.P.length, prev = x.P[n - 2];
    const dlt = q - prev, spike = st.kind === 'crash' ? dlt < -st.thr : dlt > st.thr;
    st.age = spike ? 0 : (st.age >= 0 ? st.age + 1 : -1);
    if (spike) UI.spike(s, Math.abs(dlt));
    // resolve open signals
    for (const g of st.open) {
      if (g.state === 'await') { g.entry = q; g.entryT = e; g.state = 'open'; g.ticks = 0; g.sl = +(q - g.dir * g.slPts).toFixed(6); g.tp = +(q + g.dir * g.tpPts).toFixed(6); DB.putSig(g); continue; }
      g.ticks++; const mv = (q - g.entry) * g.dir;
      if (mv <= -g.slPts) this.close(g, 'stop', mv, e); else if (mv >= g.tpPts) this.close(g, 'target', mv, e); else if (g.ticks >= g.hold) this.close(g, 'expired', mv, e);
    }
    st.open = st.open.filter(g => g.state !== 'closed');
    // new signals: build a small context using the incremental spike age
    const acts = dayLocked() ? [] : this.active(s); if (!acts.length) return;
    for (const a of acts) {
      if (st.open.some(g => g.key === a.key)) continue;
      const S0 = Core.STRATS[a.key], p = a.params;
      let dir = 0;
      if (a.key === 'emaRsi') {
        const w = x.P.slice(-Math.max(600, p.slow * 3)), c = { prices: w, kind: st.kind }; S0.prep(c, p);
        c.age = { [w.length - 1]: st.age }; dir = S0.signal(c, w.length - 1, p);
      } else dir = S0.signal({ kind: st.kind, age: { [n - 1]: st.age } }, n - 1, p);
      if (!dir) continue;
      if (a.v && a.v.u && (a.v.allowed || a.v.rules)) {
        const W = x.P.slice(-4000), WT = x.T.slice(-4000), F = Evolve.tickFeatures(W, a.v.u), j = W.length - 1;
        if (a.v.allowed && a.v.thr && !a.v.allowed.includes(Evolve.regimeAt(F, j, a.v.thr))) continue;
        if (a.v.rules && !Evolve.passRules(a.v.rules, Evolve.tickFeat({ F, P: W, T: WT, u: a.v.u, ctx: { age: { [j]: st.age } } }, j))) continue;
      }
      const g = { id: s + '|' + a.key + '|' + e, sym: s, key: a.key, name: S0.name, dir, t: e, state: 'await', tpPts: p.tp, slPts: p.sl, hold: p.hold, grade: a.grade, signalPrice: q, oos: a.v && a.v.oos ? { n: a.v.oos.n, winRate: a.v.oos.winRate, ev: a.v.oos.ev, pf: a.v.oos.pf } : null, cond: UI.condCache[s] ? UI.condCache[s].label : '' };
      st.open.push(g); App.signals.unshift(g); DB.putSig(g);
      if (g.grade !== 'Unvalidated' && (!S.notify.strong || g.grade === 'Strong'))
        notify('sig', `${g.dir > 0 ? 'BUY' : 'SELL'} ${App.info(s).name}`, `${S0.name} · ${g.grade} · TP ${p.tp} / SL ${p.sl} pts · fills at next tick`);
      UI.signalsChanged();
    }
  },
  close(g, outcome, mv, e) { g.state = 'closed'; g.outcome = outcome; g.pnl = mv; g.exitT = e; DB.putSig(g); UI.signalsChanged();
    const v = App.val[g.sym + '|' + g.key]; if (v && v.source === 'Auto-Lab') AL.benchCheck(g.sym, g.key, App.signals.filter(s => s.sym === g.sym && s.key === g.key && s.outcome && s.grade !== 'Unvalidated').map(s => s.pnl / (s.slPts || 1))); }
};

// ---------------- UI ----------------
const UI = {
  tab: 'today', condCache: {}, bResult: null,
  bind() {
    $('#nav').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; if (b.id === 'navMore') { const on = $('#nav').classList.toggle('more'); b.textContent = on ? 'Less ◂' : 'More ▸'; b.setAttribute('aria-expanded', on); if (on) $('#nav .adv').scrollIntoView({ inline: 'start', block: 'nearest' }); return; } this.show(b.dataset.t); });
    const h = location.hash.slice(1); if (h && $('#t-' + h)) this.show(h);
    $('#mSym').onchange = () => Chart.draw(); $('#mTf').onchange = () => Chart.draw();
    ['iEma', 'iBb', 'iSr', 'iTl', 'iSq', 'iSp'].forEach(i => ($('#' + i).onchange = () => Chart.draw()));
    $('#mOlder').onclick = async e => { e.target.disabled = true; try { await App.loadOlder($('#mSym').value); } catch (er) { log(er.message); } e.target.disabled = false; Chart.draw(); };
    Risk.bind(); Replay.bind();
    $('#alToggle').onclick = () => AL.toggle(); if ($('#alExport')) $('#alExport').onclick = () => EXP.go(); if ($('#alCopyAlerts')) $('#alCopyAlerts').onclick = () => EXP.copyAlerts(); $('#alCost').onchange = e => { S.alCost = +e.target.value || 0; saveS(); for (const k in AL.st) { const j = AL.st[k]; delete j.exam; j.armed = false; j.pop = (j.pop || []).map(x => ({ params: x.params })); j.best = null; } AL.cdata = {}; AL.data = {}; DB.kvSet('evo', AL.st); AL.render(); };
    $('#alMarkets').onchange = e => { const n = e.target.dataset.al; if (!n) return; S.alMarkets = [...document.querySelectorAll('#alMarkets input:checked')].map(i => i.dataset.al); saveS(); if (S.alOn) AL.ensureSubscribed(); AL.render(); };
    $('#resRun').onclick = () => Res.run(); $('#cyRun').onclick = () => Res.cycles(); $('#resPred').onclick = () => Res.predict(); $('#resJson').onclick = () => Res.exportJson();
    $('#resAuto').checked = !!S.resAuto; $('#resAuto').onchange = e => { S.resAuto = e.target.checked; saveS(); };
    $('#sRun').onclick = () => Lab.run(); $('#rvRun').onclick = () => Review.run(); $('#lRun').onclick = () => Lv.test();
    $('#lvT').onchange = e => { S.lv.minT = Math.max(2, +e.target.value || 3); saveS(); Lv.cache = {}; }; $('#lvTol').onchange = e => { S.lv.tol = Math.max(0.05, +e.target.value || 0.25); saveS(); }; $('#sAll').onclick = () => Lab.all();
    $('#bStrat').onchange = () => this.bParams(); $('#bSym').onchange = () => this.bScale();
    $('#bRun').onclick = () => BT.run(); $('#bCompare').onclick = () => BT.compare(); $('#bCsv').onclick = () => BT.csv();
    $('#vSym').onchange = () => this.strategies();
    $('#cfgEp').onchange = e => { S.endpoint = e.target.value; saveS(); };
    $('#cfgApp').onchange = e => { S.appId = e.target.value.trim() || '1089'; saveS(); };
    $('#cfgPages').onchange = e => { S.backfillPages = Math.max(1, Math.min(40, +e.target.value || 4)); saveS(); };
    $('#cfgReconnect').onclick = () => { try { D.ws && D.ws.close(); } catch { } clearTimeout(D.rt); D.rt = null; D.start().then(ok => ok && App.afterConnect()); };
    const nmap = { nSig: 'sig', nStrong: 'strong', nVol: 'vol', nConn: 'conn', nLvl: 'lvl', nLvNear: 'lvNear', nLvBreak: 'lvBreak', nLvSq: 'lvSq' };
    $('#alertSyms').onchange = () => { const all = [...document.querySelectorAll('#alertSyms input')]; const on = all.filter(i => i.checked).map(i => i.dataset.a); S.alertSyms = on.length === all.length ? null : on; saveS(); };
    for (const id in nmap) $('#' + id).onchange = e => { S.notify[nmap[id]] = e.target.checked; saveS(); };
    $('#cfgUnval').onchange = e => { S.unvalidated = e.target.checked; saveS(); };
    $('#nAllow').onclick = async () => { try { const p = await Notification.requestPermission(); toast('Notifications: ' + p); } catch { toast('This browser does not support notifications here. Add to Home Screen first.'); } };
    $('#xtSearch').oninput = () => this.settings();
    $('#xtList').onchange = e => { const sy = e.target.dataset.x; if (!sy) return; S.extra = S.extra || []; if (e.target.checked) { if (!S.extra.includes(sy)) S.extra.push(sy); if (!S.selected.includes(sy)) S.selected.push(sy); } else { S.extra = S.extra.filter(v => v !== sy); S.selected = S.selected.filter(v => v !== sy); } saveS(); App.afterConnect(); };
    $('#cfgSyms').onchange = e => { const c = e.target; if (!c.dataset.s) return; S.selected = [...document.querySelectorAll('#cfgSyms input:checked')].map(i => i.dataset.s); saveS(); App.afterConnect(); };
    $('#xCsv').onclick = () => { const s = $('#xSym').value, x = Store.get(s); exportCsv(`${s}-ticks.csv`, ['epoch', 'time_utc', 'price', 'change'], x.T.map((t, i) => [t, new Date(t * 1000).toISOString(), x.P[i], i ? +(x.P[i] - x.P[i - 1]).toFixed(6) : ''])); };
    $('#xClear').onclick = async () => { const s = $('#xSym').value; if ($('#xClear').dataset.arm !== s) { $('#xClear').dataset.arm = s; $('#xClear').textContent = 'Tap again to delete ' + s; return; } $('#xClear').dataset.arm = ''; $('#xClear').textContent = 'Delete stored ticks'; await DB.delTicks(s); Store.d[s] = undefined; delete Store.d[s]; toast('Deleted stored ticks for ' + s); this.renderAll(); };
  },
  show(t) { this.tab = t; if (document.querySelector(`#nav .adv[data-t="${t}"]`)) { $('#nav').classList.add('more'); $('#navMore').textContent = 'Less ◂'; } document.querySelectorAll('section.tab').forEach(s => s.classList.toggle('on', s.id === 't-' + t)); document.querySelectorAll('#nav button').forEach(b => { b.classList.toggle('on', b.dataset.t === t); if (b.dataset.t === t) b.scrollIntoView({ inline: 'nearest', block: 'nearest' }); }); history.replaceState(null, '', '#' + t); this.renderAll(); if (t === 'markets') Chart.draw(); },
  fillSelects() {
    const all = App.symbols.length ? App.symbols : S.selected.map(s => App.info(s));
    const sel = all.filter(x => S.selected.includes(x.symbol));
    const opts = list => list.map(x => `<option value="${esc(x.symbol)}">${esc(x.name)}</option>`).join('');
    for (const id of ['mSym', 'sSym', 'bSym', 'vSym', 'xSym', 'rSym', 'rpSym', 'resSym']) { const el = $('#' + id), v = el.value; el.innerHTML = opts(sel.length ? sel : all); if (v) el.value = v; }
    $('#bStrat').innerHTML = Object.entries(Core.STRATS).map(([k, s]) => `<option value="${k}">${esc(s.name)}</option>`).join('');
    this.bParams(); this.bScale();
  },
  settings() {
    $('#cfgEp').value = S.endpoint; $('#cfgApp').value = S.appId; $('#cfgPages').value = S.backfillPages;
    $('#nSig').checked = S.notify.sig; $('#nStrong').checked = S.notify.strong; $('#nVol').checked = S.notify.vol; $('#nConn').checked = S.notify.conn; $('#nLvl').checked = S.notify.lvl; $('#nLvNear').checked = S.notify.lvNear; $('#nLvBreak').checked = S.notify.lvBreak; $('#nLvSq').checked = S.notify.lvSq;
    $('#alertSyms').innerHTML = S.selected.map(sy => `<label class="c"><input type="checkbox" data-a="${esc(sy)}" ${!S.alertSyms || S.alertSyms.includes(sy) ? 'checked' : ''}> ${esc(App.info(sy).name)}</label>`).join(''); $('#lvT').value = S.lv.minT; $('#lvTol').value = S.lv.tol; $('#cfgUnval').checked = S.unvalidated;
    const all = App.all || load('allSymbols', []), q = ($('#xtSearch') && $('#xtSearch').value || '').toLowerCase().trim();
    const others = all.filter(x => !Core.kindOf(x.symbol, x.name) && (!q || (x.name + ' ' + x.symbol + ' ' + x.market + ' ' + x.sub).toLowerCase().includes(q))).slice(0, 60);
    if ($('#xtList')) $('#xtList').innerHTML = all.length ? (others.length ? others.map(x => `<label class="c"><input type="checkbox" data-x="${esc(x.symbol)}" ${(S.extra || []).includes(x.symbol) ? 'checked' : ''}> ${esc(x.name)} <span class="mute">${esc(x.market)}${x.sub ? ' · ' + esc(x.sub) : ''}</span></label>`).join('') : '<span class="mute">No match in Deriv\'s feed. Markets only on MT5 (some single stocks) can\'t be added.</span>') : '<span class="mute">Connect first to load Deriv\'s market list.</span>';
    $('#cfgSyms').innerHTML = App.symbols.length ? App.symbols.map(x => `<label class="c"><input type="checkbox" data-s="${esc(x.symbol)}" ${S.selected.includes(x.symbol) ? 'checked' : ''}> ${esc(x.name)} <span class="mute">${esc(x.symbol)}</span></label>`).join('') : '<span class="mute">Connect to discover instruments.</span>';
  },
  renderAll() {
    if (this.tab === 'today') Today.render();
    if (this.tab === 'dash') this.dash();
    if (this.tab === 'scan') this.scan();
    if (this.tab === 'strat') this.strategies();
    if (this.tab === 'stats') Lab.sigStats();
    if (this.tab === 'risk') Risk.render();
    if (this.tab === 'auto') { AL.renderMarkets(); AL.render(); if ($('#alNext')) { $('#alNext').innerHTML = NX.html; NX.wire($('#alNext')); } NX.refresh(); }
    if (this.tab === 'today') { if ($('#tdNext')) { $('#tdNext').innerHTML = NX.html; NX.wire($('#tdNext')); } if (Date.now() - NX.at > 60000) NX.refresh(); }
    if (this.tab === 'bt') { const r = riskOpt(); $('#lsRisk').textContent = `Using Risk tab: $${fmt(r.balance, 2)} balance, ${r.riskPct}% risk per trade, $${r.pv} per point per lot, minimum ${r.minLot} lot.`; }
    if (this.tab !== 'replay') Replay.pause();
    if (this.tab === 'set') { const s = $('#xSym').value, x = Store.d[s]; $('#xInfo').textContent = x ? `${x.T.length.toLocaleString()} ticks in memory, ${ts(x.T[0])} → ${ts(x.T[x.T.length - 1])}` : ''; }
  },
  periodic() { if (this.tab === 'dash') this.dash(); if (this.tab === 'scan') this.scan(); },
  onTick(s, q, e) { if (this.tab === 'markets' && $('#mSym').value === s) Chart.tick(q, e); if (this.tab === 'scan') { const c = document.getElementById('px-' + s); if (c) c.textContent = q; } },
  spike(s, mag) { if (this.tab === 'markets' && $('#mSym').value === s) Chart.draw(true); },
  signalsChanged() { if (this.tab === 'dash') this.dash(); if (this.tab === 'stats') Lab.sigStats(); },
  dash() {
    const tot = S.selected.reduce((a, s) => a + (Store.d[s] ? Store.d[s].T.length : 0), 0);
    const closed = App.signals.filter(g => g.outcome && g.grade !== 'Unvalidated'), wins = closed.filter(g => g.pnl > 0).length;
    const validated = Object.values(App.val).filter(v => ['Strong', 'Moderate'].includes(v.grade)).length;
    $('#dashKpi').innerHTML = [
      ['Connection', D.status === 'online' ? (D.mode === 'current' ? 'Live · current' : 'Live · legacy') : D.status],
      ['Markets monitored', S.selected.length],
      ['Ticks stored', tot.toLocaleString()],
      ['Validated strategies', validated],
      ['Live signal results', closed.length ? `${wins}/${closed.length} won` : 'None yet']
    ].map(([l, v]) => `<div class="card kpi"><div class="l">${l}</div><div class="big">${esc(v)}</div></div>`).join('');
    $('#coverage').innerHTML = '<thead><tr><th>Market</th><th>Last price</th><th>Ticks</th><th>From</th><th>To</th><th>Gaps</th></tr></thead><tbody>' + S.selected.map(s => {
      const x = Store.d[s] || { T: [], P: [] }, n = x.T.length;
      return `<tr><td>${esc(App.info(s).name)}</td><td>${n ? x.P[n - 1] : '–'}</td><td>${n.toLocaleString()}</td><td>${ts(x.T[0])}${x.earliestReached ? ' (earliest)' : ''}</td><td>${ts(x.T[n - 1])}</td><td>${x.gaps || 0}</td></tr>`;
    }).join('') + '</tbody>';
    const rs = App.signals.slice(0, 8);
    $('#recentSignals').innerHTML = rs.length ? '<table class="stack"><thead><tr><th>Time</th><th>Market</th><th>Side</th><th>Strategy</th><th>Grade</th><th>Result</th></tr></thead><tbody>' + rs.map(g => `<tr><td>${ts(g.t)}</td><td>${esc(App.info(g.sym).name)}</td><td class="${g.dir > 0 ? 'up' : 'dn'}">${g.dir > 0 ? 'BUY' : 'SELL'}</td><td>${esc(g.name)}</td><td><span class="chip g-${esc(g.grade.split(' ')[0])}">${esc(g.grade)}</span></td><td>${g.outcome ? esc(g.outcome) + ' ' + fmt(g.pnl, 2) : g.state === 'await' ? 'awaiting fill' : 'open'}</td></tr>`).join('') + '</tbody></table>' : '<span class="mute">No signals yet. The scanner only signals when a strategy has passed out-of-sample validation on that market (Strategies tab).</span>';
  },
  scan() {
    const rows = S.selected.map(s => {
      const x = Store.d[s]; if (!x || x.T.length < 3000) return `<tr><td>${esc(App.info(s).name)}</td><td id="px-${esc(s)}">${x && x.P.length ? x.P[x.P.length - 1] : '–'}</td><td colspan="8" class="mute">Collecting data…</td></tr>`;
      const w = 40000, P = x.P.slice(-w), T = x.T.slice(-w), c = Core.candles(P, T, 60), k = Core.condition(c), prevC = this.condCache[s];
      this.condCache[s] = k;
      if (prevC && prevC.atrRatio && k.atrRatio && ((prevC.atrRatio < 1.5 && k.atrRatio >= 1.5) || (prevC.atrRatio > 0.6 && k.atrRatio <= 0.6))) notify('vol', 'Volatility change', `${App.info(s).name}: ${k.label}`);
      const st = Signals.st[s] || {}, acts = Signals.active(s), open = (st.open || []).map(g => `<span class="chip ${g.dir > 0 ? 'up' : 'dn'}">${g.dir > 0 ? 'BUY' : 'SELL'} ${esc(g.name)}</span>`).join(' ');
      return `<tr><td>${esc(App.info(s).name)}</td><td id="px-${esc(s)}">${x.P[x.P.length - 1]}</td><td>${esc(k.trend || '–')}</td><td>${esc(k.label)}</td><td>${fmt(k.atr, 3)}</td><td>${fmt(k.rsi, 1)}</td><td>${st.age >= 0 ? st.age + ' ticks' : '–'}</td><td>${Lv.status[s] ? `${Lv.status[s].r ? 'R ' + fmt(Lv.status[s].r.price, 2) : ''}${Lv.status[s].s ? ' · S ' + fmt(Lv.status[s].s.price, 2) : ''}${Lv.status[s].squeeze ? ' · <b class="acc">squeeze</b>' : ''}` : '–'}</td><td>${acts.length ? acts.map(a => `<span class="chip g-${esc(a.grade)}">${esc(Core.STRATS[a.key].name)}</span>`).join(' ') : '<span class="mute">none validated</span>'}</td><td>${open || 'No trade'}</td></tr>`;
    });
    $('#scanTable').innerHTML = '<thead><tr><th>Market</th><th>Price</th><th>Trend</th><th>Condition</th><th>ATR 1m</th><th>RSI 1m</th><th>Since spike</th><th>Nearest levels</th><th>Armed strategies</th><th>Signal</th></tr></thead><tbody>' + rows.join('') + '</tbody>';
  },
  bParams() {
    const k = $('#bStrat').value || 'drift', p = Core.STRATS[k].params;
    const labels = { wait: 'Ticks since spike', tp: 'Take profit (pts)', sl: 'Stop loss (pts)', hold: 'Max hold (ticks)', fast: 'Fast EMA (ticks)', slow: 'Slow EMA (ticks)', rsiN: 'RSI length (ticks)', rsiLvl: 'RSI pullback level' };
    $('#bParams').innerHTML = Object.entries(p).map(([n, v]) => `<label class="f">${labels[n] || n}<input type="number" step="any" id="bp-${n}" value="${v}"></label>`).join('');
  },
  bScale() {
    const s = $('#bSym').value, x = Store.d[s]; if (!x || x.P.length < 500) { $('#bScale').textContent = 'Not enough stored ticks for this market yet.'; return; }
    const st = Core.spikeStudy(x.P.slice(-50000), null, App.info(s).kind);
    $('#bScale').textContent = `Scale guide for ${App.info(s).name}: median tick move ${fmt(st.medianMove, 4)} pts · median spike ${fmt(st.magnitude && st.magnitude.median, 2)} pts · ${x.T.length.toLocaleString()} ticks available.`;
  },
  strategies() {
    const s = $('#vSym').value;
    $('#stratList').innerHTML = Object.entries(Core.STRATS).map(([k, st]) => {
      const v = App.val[s + '|' + k];
      return `<div class="card"><div class="row" style="justify-content:space-between;margin:0"><h3 style="margin:0">${esc(st.name)}</h3>${v ? `<span class="chip g-${esc(v.grade.split(' ')[0])}">${esc(v.grade)}</span>` : '<span class="chip">Not validated</span>'}</div>
      <p class="mute">${esc(st.about)}</p>
      <p class="mute">Entry: signal on tick i, fill at the next tick's price. Exit: first of take-profit, stop-loss, or max-hold (closed at market). One position at a time. Defaults: ${esc(Object.entries(st.params).map(([a, b]) => a + ' ' + b).join(', '))}</p>
      ${v ? Val.render(v) : ''}
      <button data-v="${k}">${v ? 'Re-validate' : 'Validate'} on ${esc(App.info(s).name)}</button></div>`;
    }).join('');
    document.querySelectorAll('#stratList button[data-v]').forEach(b => (b.onclick = () => Val.run(s, b.dataset.v, b)));
  }
};

// ---------------- my levels: wick-to-wick map, counter-trendlines, squeezes ----------------
const Lv = {
  cache: {}, maps: {}, status: {}, alerted: {}, busy: false,
  opt() { return { minTouches: S.lv.minT, tol: S.lv.tol }; },
  async candles(sym, gran, pages = 1, maxAge = 300) {
    const key = sym + '|' + gran + '|' + pages, h = this.cache[key];
    if (h && Date.now() - h.t < maxAge * 1000) return h.c;
    let all = [], end = 'latest';
    for (let p = 0; p < pages; p++) {
      const r = await D.send({ ticks_history: sym, end: String(end), count: 1000, style: 'candles', granularity: gran });
      const c = (r.candles || []).map(x => ({ time: +x.epoch, open: +x.open, high: +x.high, low: +x.low, close: +x.close }));
      if (!c.length) break;
      const older = all.length ? c.filter(x => x.time < all[0].time) : c;
      all = older.concat(all); end = c[0].time - 1;
      if (c.length < 1000) break;
    }
    this.cache[key] = { t: Date.now(), c: all };
    return all;
  },
  // Horizontal levels from H4, H1 and M30 wicks, merged when they line up across timeframes.
  async map(sym) {
    const out = [];
    for (const [g, name, age] of [[14400, 'H4', 600], [3600, 'H1', 300], [1800, 'M30', 60]]) {
      const c = await this.candles(sym, g, 1, age); if (c.length < 60) continue;
      for (const L of Core.horizontalLevels(c.slice(0, -1), this.opt())) out.push(Object.assign(L, { tf: name })); // closed candles only
    }
    out.sort((a, b) => a.price - b.price);
    const merged = [];
    for (const L of out) {
      const m = merged[merged.length - 1];
      if (m && L.price - m.price <= Math.max(m.tol, L.tol)) { m.price = (m.price * m.touches + L.price * L.touches) / (m.touches + L.touches); m.touches += L.touches; if (!m.tfs.includes(L.tf)) m.tfs.push(L.tf); m.tol = Math.max(m.tol, L.tol); }
      else merged.push({ price: L.price, touches: L.touches, tfs: [L.tf], tol: L.tol });
    }
    this.maps[sym] = merged; return merged;
  },
  alert(key, ttl, title, body, type) {
    if (!S.notify.lvl || !S.notify[type]) return;
    const sym = key.split('|')[0]; if (S.alertSyms && !S.alertSyms.includes(sym)) return;
    const now = Date.now(); if (this.alerted[key] && now - this.alerted[key] < ttl * 1000) return;
    this.alerted[key] = now; notify('lvl', title, body + ' · level alert, not a validated signal');
  },
  // Runs every minute: redraws the map from the latest closed candles and checks alerts.
  async scan() {
    if (this.busy || D.status !== 'online') return; this.busy = true;
    try {
      for (const s of S.selected) {
        const x = Store.get(s), q = x.P[x.P.length - 1]; if (q == null) continue;
        const nm = App.info(s).name, map = await this.map(s);
        const R = map.find(L => L.price > q), Sp = [...map].reverse().find(L => L.price <= q);
        const st = this.status[s] = { r: R, s: Sp, squeeze: null };
        for (const L of map) if ((L.tfs.length > 1 || L.tfs.includes('H4')) && Math.abs(q - L.price) <= L.tol)
          this.alert(`${s}|near|${L.price.toFixed(3)}`, 7200, `${nm} on a key level`, `Price ${q} is at a ${L.touches}-wick level ${fmt(L.price, 2)} (${L.tfs.join('/')})`, 'lvNear');
        const c = await this.candles(s, 1800, 1, 60); if (c.length < 140) continue;
        const i = c.length - 2, cl = c[i], pv = c[i - 1]; // last CLOSED M30 candle
        for (const L of map) if (pv.close <= L.price && cl.close > L.price && cl.open < cl.close)
          this.alert(`${s}|brk|${cl.time}|${L.price.toFixed(3)}`, 86400, `${nm}: M30 body close above level`, `Closed ${cl.close} above ${fmt(L.price, 2)} (${L.touches} wicks, ${L.tfs.join('/')})`, 'lvBreak');
        for (const T of Core.trendLines(c, Object.assign({ to: i }, this.opt()))) if (T.type === 'R' && pv.close <= T.at(i - 1) && cl.close > T.at(i) + T.tol)
          this.alert(`${s}|tl|${cl.time}`, 86400, `${nm}: M30 close above ${T.slope} trendline`, `${T.touches}-wick line broken at ${fmt(T.at(i), 2)}`, 'lvBreak');
        const sq = Core.squeezeAt(c, i), sqPrev = Core.squeezeAt(c, i - 1);
        st.squeeze = sq && sq.ok ? sq : null;
        if (sq && sq.ok) this.alert(`${s}|sq|${Math.floor(cl.time / 10800)}`, 10800, `${nm} consolidating`, `M30 range ${fmt(sq.lo, 2)}–${fmt(sq.hi, 2)}, volatility down to ${Math.round(sq.contraction * 100)}% of normal`, 'lvSq');
        const kind = App.info(s).kind;
        if (sqPrev && sqPrev.ok && (kind === 'boom' ? cl.close < sqPrev.lo : cl.close > sqPrev.hi))
          this.alert(`${s}|sqb|${cl.time}`, 86400, `${nm}: breakout from consolidation`, `M30 closed ${cl.close} ${kind === 'boom' ? 'below' : 'above'} the box ${fmt(kind === 'boom' ? sqPrev.lo : sqPrev.hi, 2)}`, 'lvSq');
      }
    } catch (e) { log('Levels: ' + e.message); }
    this.busy = false;
  },
  // "Do my lines hold?" on real Deriv candles (up to 3,000 per timeframe).
  async test() {
    const s = $('#sSym').value, g = +$('#lTf').value, kind = App.info(s).kind, btn = $('#lRun');
    btn.disabled = true; btn.textContent = 'Fetching candles…';
    try {
      const c = (await this.candles(s, g, 3, 300)).slice(0, -1);
      if (c.length < 300) { $('#lOut').innerHTML = '<div class="warn">Deriv returned too few candles for this timeframe.</div>'; return; }
      btn.textContent = 'Testing…'; await new Promise(r => setTimeout(r, 30));
      const h = Core.respectTest(c, Object.assign({ type: 'h' }, this.opt())), t = Core.respectTest(c, Object.assign({ type: 't' }, this.opt()));
      const b = Core.breakoutStudy(c, { dir: kind === 'boom' ? -1 : 1 });
      const tfn = $('#lTf').selectedOptions[0].textContent, row = (nm, r) => `<tr><td>${nm}</td><td>${pct(r.real.p)} <span class="mute">(${pct(r.real.lo)}–${pct(r.real.hi)}, n=${r.real.n})</span></td><td>${pct(r.placebo.p)} <span class="mute">(n=${r.placebo.n})</span></td><td>${fmt(r.pValue, 3)}</td><td><b>${esc(r.verdict)}</b></td></tr>`;
      $('#lOut').innerHTML = `<div class="card"><h3 style="margin-top:0">${esc(App.info(s).name)} · ${tfn} · ${c.length.toLocaleString()} real candles, ${ts(c[0].time)} → ${ts(c[c.length - 1].time)}</h3>
      <p class="mute">Lines are rebuilt as the test walks forward through the second half, using only candles before each moment. "Held" = price moved 1 ATR away before a candle closed through the line. The comparison is the same lines shifted 1.5–4 ATR up or down: if your lines beat those, the exact placement matters.</p>
      <table class="stack"><thead><tr><th>Lines</th><th>Held on your lines</th><th>Held on shifted lines</th><th>p-value</th><th>Verdict</th></tr></thead><tbody>${row('Wick-to-wick horizontals', h)}${row('Counter-trendlines', t)}</tbody></table></div>
      <div class="card"><h3 style="margin-top:0">Consolidation → breakout runs</h3>
      <p class="mute">Every ${tfn} candle that closed ${kind === 'boom' ? 'below the prior 20-candle low' : 'above the prior 20-candle high'}. "Ran" = moved 3 ATR in the breakout direction before going 1 ATR against the entry close (break-even ${pct(b.breakEven)}).</p>
      <table class="stack"><thead><tr><th>Breakout type</th><th>Breakouts</th><th>Ran 3 ATR first</th><th>Median run (ATR)</th></tr></thead><tbody>
      <tr><td>After a squeeze</td><td>${b.squeeze.breakouts}</td><td>${pct(b.squeeze.p)} <span class="mute">(${pct(b.squeeze.lo)}–${pct(b.squeeze.hi)})</span></td><td>${fmt(b.squeeze.medianRun, 2)}</td></tr>
      <tr><td>Ordinary</td><td>${b.plain.breakouts}</td><td>${pct(b.plain.p)} <span class="mute">(${pct(b.plain.lo)}–${pct(b.plain.hi)})</span></td><td>${fmt(b.plain.medianRun, 2)}</td></tr></tbody></table>
      <p><b>${esc(b.verdict)}.</b> ${b.squeeze.n >= 20 ? (b.squeeze.p > b.breakEven ? 'Squeeze breakouts beat break-even here.' : 'Squeeze breakouts do not beat break-even here.') : ''}</p></div>`;
    } catch (e) { $('#lOut').innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
    finally { btn.disabled = false; btn.textContent = 'Test my lines'; }
  }
};
setInterval(() => Lv.scan(), 60000); setTimeout(() => Lv.scan(), 15000);

// ---------------- trade plan from levels + journal ----------------
// Buy the drift on Crash at support, sell the drift on Boom at resistance.
// Two setups per market: a dip/rally into a level that closes back on the right
// side, and a breakout (M30 body close through the next level). Graded by confluence.
const Plan = {
  journal: load('journal', []),
  async build(sym) {
    const kind = App.info(sym).kind; let d = kind === 'boom' ? -1 : 1; const x = Store.get(sym), q = x.P[x.P.length - 1];
    if (q == null) return null;
    const map = await Lv.map(sym), m30 = await Lv.candles(sym, 1800, 1, 60), h4 = await Lv.candles(sym, 14400, 1, 600);
    if (m30.length < 140 || !map.length) return { kind, q, none: 'Not enough candle history or levels yet.' };
    const i = m30.length - 2, a = Core.typicalAtr(m30, i + 1);
    const hc = h4.slice(0, -1).map(c => c.close), e20 = Core.ema(hc, 20), e50 = Core.ema(hc, 50), n = hc.length - 1;
    const h4dir = n > 60 ? (e20[n] > e50[n] && e20[n] > e20[n - 5] ? 1 : e20[n] < e50[n] && e20[n] < e20[n - 5] ? -1 : 0) : 0;
    if (!kind) d = h4dir || 1;
    const lines = Core.trendLines(m30, Object.assign({ to: i + 1 }, Lv.opt())), sq = Core.squeezeAt(m30, i);
    const below = map.filter(L => L.price < q).reverse(), above = map.filter(L => L.price > q);
    const zone = d > 0 ? below : above, wall = d > 0 ? above : below; // where we enter vs where we take profit
    const st = Signals.st[sym], spike = kind && st && st.thr ? Core.spikeStudy(x.P.slice(-50000), null, kind).magnitude : null;
    const conf = (L, extra) => {
      const pts = [];
      if (L.touches >= 5) pts.push(`${L.touches} wicks`);
      if (L.tfs.length > 1 || L.tfs.includes('H4')) pts.push(L.tfs.join('/') + ' level');
      if (h4dir === d) pts.push('H4 trend with you');
      if (lines.some(T => Math.abs(T.at(i) - L.price) <= 2 * L.tol)) pts.push('trendline meets level');
      return pts.concat(extra || []);
    };
    const grade = (pts, rr) => { const n = pts.length + (rr >= 1.5 ? 1 : 0); let g = n >= 5 ? 'A+' : n === 4 ? 'A' : n === 3 ? 'B+' : n === 2 ? 'B' : 'C'; if (rr < 0.5) g = 'C'; else if (rr < 1 && ['A+', 'A', 'B+'].includes(g)) g = 'B'; return g; };
    const beyond = (list, from) => list.filter(L => (L.price - from) * d >= a); // targets at least 1 ATR away
    const setups = [];
    const L1 = zone[0], T1 = L1 ? beyond(wall, L1.price)[0] : wall[0], B1 = wall[0], B2 = B1 ? beyond(wall, B1.price)[0] : null;
    if (L1 && T1) {
      const entry = L1.price, exit = L1.price - d * (L1.tol + 0.5 * a), tp = T1.price - d * T1.tol, rr = Math.abs(tp - entry) / Math.abs(entry - exit), pts = conf(L1);
      const T2 = beyond(wall, T1.price)[0];
      setups.push({ type: d > 0 ? 'Dip buy at support' : 'Rally sell at resistance', dir: d, entry, tp, tp2: T2 && T2.price - d * T2.tol, exit, rr, pts, grade: grade(pts, rr), level: L1,
        trigger: `Wait for price to reach ${fmt(entry, 2)}, then an M30 candle to close back ${d > 0 ? 'above' : 'below'} it.`,
        out: `Get out if an M30 body closes ${d > 0 ? 'below' : 'above'} ${fmt(exit, 2)}.`,
        live: Math.abs(q - entry) <= L1.tol * 2 ? 'Price is in the zone now' : `${fmt(Math.abs(q - entry), 2)} pts away` });
    }
    if (B1 && B2) {
      const entry = B1.price, exit = B1.price - d * (B1.tol + 0.5 * a), tp = B2.price - d * B2.tol, rr = Math.abs(tp - entry) / Math.abs(entry - exit);
      const pts = conf(B1, sq && sq.ok ? ['coming out of a squeeze'] : []);
      const cl = m30[i], fired = d > 0 ? cl.close > B1.price && m30[i - 1].close <= B1.price : cl.close < B1.price && m30[i - 1].close >= B1.price;
      setups.push({ type: d > 0 ? 'Breakout buy' : 'Breakdown sell', dir: d, entry, tp, tp2: null, exit, rr, pts, grade: grade(pts, rr), level: B1,
        trigger: `Wait for an M30 body to close ${d > 0 ? 'above' : 'below'} ${fmt(B1.price, 2)}; enter on the close or the retest.`,
        out: `Get out if an M30 body closes back ${d > 0 ? 'below' : 'above'} ${fmt(exit, 2)}.`,
        live: fired ? 'TRIGGERED on the last M30 close' : `${fmt(Math.abs(q - B1.price), 2)} pts to the level` });
    }
    return { kind, d, q, h4dir, setups, spike, sq: sq && sq.ok, drift: kind && x.P.length > 20000 ? x.P.slice(-100000) : null };
  },
  async render(sym) {
    const el = $('#mPlan'); if (!el) return;
    if (dayLocked()) { el.innerHTML = '<div class="stop">You hit your daily limit. No plans or signals until tomorrow. Close MT5 for today.</div>'; return; }
    let p; try { p = await this.build(sym); } catch (e) { el.innerHTML = `<span class="mute">${esc(e.message)}</span>`; return; }
    if ($('#mSym').value !== sym) return;
    if (!p) { el.innerHTML = '<span class="mute">Waiting for prices…</span>'; return; }
    if (p.none) { el.innerHTML = `<span class="mute">${esc(p.none)}</span>`; return; }
    const rk = load('risk', {}), bal = +rk.rBal || 0, pctR = +rk.rPct || 2, pv = +rk.rPv || 1, min = +rk.rMin || 0.2, step = +rk.rStep || 0.01;
    const spikeDist = p.spike ? p.spike.median : null;
    el.innerHTML = `<p class="mute">H4 trend: <b>${p.h4dir > 0 ? 'up' : p.h4dir < 0 ? 'down' : 'flat'}</b>${p.sq ? ' · M30 is in a squeeze' : ''}. ${p.kind === 'crash' ? 'Buying the drift' : p.kind === 'boom' ? 'Selling the drift' : `Following the H4 trend: ${p.d > 0 ? 'buys' : 'sells'}`}. These are plans from your levels, not validated signals.</p>` +
      p.setups.map((u, k) => {
        const good = ['A+', 'A', 'B+'].includes(u.grade), riskPts = Math.max(Math.abs(u.entry - u.exit), spikeDist || 0);
        const lot = bal > 0 ? Risk.lot(bal, pctR, riskPts, pv, min, step) : null;
        return `<div class="card" style="${good ? '' : 'opacity:.6'}"><div class="row" style="justify-content:space-between;margin:0"><b>${esc(u.type)}</b><span class="chip ${good ? 'g-Strong' : 'g-Invalid'}">${u.grade}${good ? '' : ' · no trade'}</span></div>
        <div class="grid" style="margin:8px 0">${[['Entry', fmt(u.entry, 2)], ['Take profit', fmt(u.tp, 2) + ` (${fmt(Math.abs(u.tp - u.entry), 2)} pts)`], ['Get out', fmt(u.exit, 2) + ` (${fmt(Math.abs(u.entry - u.exit), 2)} pts)`], ['Reward : risk', fmt(u.rr, 2)]].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:17px">${v}</div></div>`).join('')}</div>
        <p style="margin:4px 0">${esc(u.trigger)}<br>${esc(u.out)}${u.tp2 ? `<br>Second target ${fmt(u.tp2, 2)}.` : ''}</p>
        ${p.drift ? (() => { const o = Core.driftOdds(p.drift, p.kind, Math.abs(u.tp - u.entry)); return o ? `<p style="margin:4px 0">Odds the drift reaches the target before the next spike: <b>${pct(o.p)}</b> (about ${Math.round(o.ticks)} ticks of drift; spikes come every ~${Math.round(o.avgGap)} ticks on average). Break-even for this plan: ${pct(Math.abs(u.entry - u.exit) / (Math.abs(u.tp - u.entry) + Math.abs(u.entry - u.exit)))}.</p>` : ''; })() : ''}
        <p class="mute" style="margin:4px 0">Why: ${u.pts.length ? esc(u.pts.join(' · ')) : 'no confluence'} · <b>${esc(u.live)}</b></p>
        ${lot ? `<p class="mute" style="margin:4px 0">Lot at ${pctR}% of $${fmt(bal, 0)}: <b>${lot.ok ? lot.lot : 'below minimum — skip'}</b>${spikeDist ? ` (sized for a ${fmt(spikeDist, 1)}-pt spike)` : ''}</p>` : '<p class="mute" style="margin:4px 0">Set your balance in the Risk tab to see a lot size.</p>'}
        <button data-track="${k}">Track this plan</button></div>`;
      }).join('');
    el.querySelectorAll('button[data-track]').forEach(b => (b.onclick = () => { const u = p.setups[+b.dataset.track]; this.track(sym, u); b.textContent = 'Tracking ✓'; b.disabled = true; }));
    this.renderJournal();
  },
  track(sym, u) {
    this.journal.unshift({ id: Date.now(), sym, type: u.type, grade: u.grade, dir: u.dir, entry: u.entry, tp: u.tp, exit: u.exit, tol: u.level.tol, state: 'waiting', t: Date.now() / 1000 });
    save('journal', this.journal.slice(0, 500)); this.renderJournal();
  },
  // Follows each tracked plan on live ticks: filled when price reaches the entry,
  // win at the take-profit, loss when price passes the get-out level, expired after 24h unfilled.
  onTick(sym, q, e) {
    let ch = false;
    for (const j of this.journal) {
      if (j.sym !== sym || j.state === 'won' || j.state === 'lost' || j.state === 'expired') continue;
      const mv = (q - j.entry) * j.dir;
      if (j.state === 'waiting') {
        if (Math.abs(q - j.entry) <= j.tol || (j.type.startsWith('Break') && mv >= 0)) { j.state = 'open'; j.openT = e; ch = true; }
        else if (e - j.t > 86400) { j.state = 'expired'; ch = true; }
      } else if (j.state === 'open') {
        if ((q - j.tp) * j.dir >= 0) { j.state = 'won'; j.pnl = Math.abs(j.tp - j.entry); j.endT = e; ch = true; notify('lvl', `Plan hit target: ${App.info(sym).name}`, `${j.type} (${j.grade}) +${fmt(j.pnl, 2)} pts`); }
        else if ((q - j.exit) * j.dir <= 0) { j.state = 'lost'; j.pnl = (q - j.entry) * j.dir; j.endT = e; ch = true; notify('lvl', `Plan stopped out: ${App.info(sym).name}`, `${j.type} (${j.grade}) ${fmt(j.pnl, 2)} pts`); }
      }
    }
    if (ch) { save('journal', this.journal.slice(0, 500)); this.renderJournal(); }
  },
  renderJournal() {
    const el = $('#mJournal'); if (!el) return;
    const done = this.journal.filter(j => j.state === 'won' || j.state === 'lost');
    const by = {}; for (const j of done) (by[j.grade] ||= []).push(j);
    const stats = Object.entries(by).sort().map(([g, a]) => { const w = a.filter(j => j.state === 'won').length; return `<tr><td>${esc(g)}</td><td>${a.length}</td><td>${pct(w / a.length)}</td><td>${fmt(a.reduce((s, j) => s + j.pnl, 0), 2)} pts</td></tr>`; }).join('');
    el.innerHTML = (stats ? `<table class="stack"><thead><tr><th>Grade</th><th>Plans closed</th><th>Won</th><th>Net</th></tr></thead><tbody>${stats}</tbody></table>` : '<p class="mute">Tap "Track this plan" on a setup and the app follows it on live prices, so you build a record of which grades actually pay.</p>') +
      (this.journal.length ? `<table class="stack"><thead><tr><th>Started</th><th>Market</th><th>Setup</th><th>Grade</th><th>Status</th></tr></thead><tbody>${this.journal.slice(0, 15).map(j => `<tr><td>${ts(j.t)}</td><td>${esc(App.info(j.sym).name)}</td><td>${esc(j.type)}</td><td>${esc(j.grade)}</td><td class="${j.state === 'won' ? 'up' : j.state === 'lost' ? 'dn' : ''}">${esc(j.state)}${j.pnl != null ? ' ' + fmt(j.pnl, 2) : ''}</td></tr>`).join('')}</tbody></table>` : '');
  }
};

// ---------------- review my past trades against the levels of the time ----------------
// Input: CSV with close_time (MT5 server time = UTC), symbol name, side, lots, open, close, profit.
// For each trade: estimate the open time from Deriv M1 candles (latest minute before the
// close that traded through the open price), rebuild H4/H1/M30 wick levels, trendlines
// and H4 trend from candles that had CLOSED before that moment, then classify the entry.
const Review = {
  parse(text) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const f = line.split(',').map(x => x.trim()); if (f.length < 7 || !/^\d{4}[.\-]\d\d[.\-]\d\d/.test(f[0])) continue;
      const t = Date.parse(f[0].replace(/\./g, '-').replace(' ', 'T') + 'Z') / 1000;
      const side = /sell/i.test(f[2]) ? -1 : 1, lots = +f[3], open = +f[4], close = +f[5], pnl = +f[6];
      if (isFinite(t) && isFinite(open) && isFinite(close)) out.push({ t, name: f[1], dir: side, lots, open, close, pnl, pts: (close - open) * side });
    }
    return out;
  },
  sym(name) {
    const n = name.toLowerCase().replace(/\s*index\s*/, '').trim();
    const hit = App.symbols.find(x => x.name.toLowerCase().replace(/\s*index\s*/, '').trim() === n);
    return hit ? hit.symbol : null;
  },
  async candlesBefore(sym, gran, endT, count) {
    const r = await D.send({ ticks_history: sym, end: String(endT), count, style: 'candles', granularity: gran });
    return (r.candles || []).map(x => ({ time: +x.epoch, open: +x.open, high: +x.high, low: +x.low, close: +x.close }));
  },
  merge(list) {
    list.sort((a, b) => a.price - b.price); const m = [];
    for (const L of list) { const p = m[m.length - 1]; if (p && L.price - p.price <= Math.max(p.tol, L.tol)) { p.price = (p.price * p.touches + L.price * L.touches) / (p.touches + L.touches); p.touches += L.touches; if (!p.tfs.includes(L.tf)) p.tfs.push(L.tf); p.tol = Math.max(p.tol, L.tol); } else m.push({ price: L.price, touches: L.touches, tfs: [L.tf], tol: L.tol }); }
    return m;
  },
  async run() {
    const f = $('#rvFile').files[0], txt = f ? await f.text() : $('#rvText').value;
    const trades = this.parse(txt || ''); const el = $('#rvOut'), btn = $('#rvRun');
    if (!trades.length) { el.innerHTML = '<div class="warn">No trades found. Use the CSV columns: close_time, symbol, side, lots, open_price, close_price, profit.</div>'; return; }
    if (D.status !== 'online') { el.innerHTML = '<div class="warn">Connect to Deriv first.</div>'; return; }
    btn.disabled = true; const big = {}, res = [];
    try {
      // one long candle pull per market and timeframe, then slice per trade (closed candles only)
      for (const tr of trades) { tr.sym = this.sym(tr.name); if (!tr.sym) continue; const b = big[tr.sym] ||= { last: 0 }; b.last = Math.max(b.last, tr.t); }
      for (const sym in big) for (const g of [14400, 3600, 1800]) { btn.textContent = `Loading ${sym} history…`; big[sym][g] = await this.candlesBefore(sym, g, big[sym].last + 3600, 1000); }
      let k = 0;
      for (const tr of trades) {
        btn.textContent = `Checking trade ${++k} of ${trades.length}…`;
        if (!tr.sym) { res.push(Object.assign(tr, { type: 'Unknown market' })); continue; }
        let openT = null, end = tr.t;
        for (let pg = 0; pg < 3 && openT == null; pg++) { // look back up to 24 hours
          const m1 = await this.candlesBefore(tr.sym, 60, end, 480); if (!m1.length) break;
          for (let i = m1.length - (pg ? 1 : 2); i >= 0; i--) if (m1[i].low <= tr.open && m1[i].high >= tr.open) { openT = m1[i].time; break; }
          end = m1[0].time - 1;
        }
        if (openT == null) { res.push(Object.assign(tr, { type: 'Open time not found' })); continue; }
        const lv = [];
        let m30 = [], h4 = [];
        for (const [g, nm] of [[14400, 'H4'], [3600, 'H1'], [1800, 'M30']]) {
          const c = big[tr.sym][g].filter(x => x.time + g <= openT); if (g === 1800) m30 = c; if (g === 14400) h4 = c;
          if (c.length >= 60) for (const L of Core.horizontalLevels(c.slice(-400), Lv.opt())) lv.push(Object.assign(L, { tf: nm }));
        }
        const map = this.merge(lv), a = m30.length > 30 ? Core.typicalAtr(m30) : NaN, d = tr.dir;
        const near = map.filter(L => Math.abs(tr.open - L.price) <= L.tol * 1.5).sort((x, y) => y.touches - x.touches)[0];
        const below = map.filter(L => (tr.open - L.price) * d > L.tol * 1.5).sort((x, y) => Math.abs(tr.open - x.price) - Math.abs(tr.open - y.price))[0];
        const hc = h4.map(c => c.close), e20 = Core.ema(hc, 20), e50 = Core.ema(hc, 50), n = hc.length - 1;
        const h4dir = n > 60 ? (e20[n] > e50[n] && e20[n] > e20[n - 5] ? 1 : e20[n] < e50[n] && e20[n] < e20[n - 5] ? -1 : 0) : 0;
        const lines = m30.length > 150 ? Core.trendLines(m30, Lv.opt()) : [];
        const lastC = m30[m30.length - 1], prevC = m30[m30.length - 2];
        const brk = lastC && prevC && map.find(L => (prevC.close - L.price) * d <= 0 && (lastC.close - L.price) * d > 0);
        let type = near ? ((tr.open - near.price) * d >= 0 ? (d > 0 ? 'At support' : 'At resistance') : (d > 0 ? 'Right under resistance' : 'Right over support')) : brk ? 'After an M30 breakout close' : 'Mid-air (no level nearby)';
        const L = near || brk;
        const pts = [];
        if (L && L.touches >= 5) pts.push('5+ wicks'); if (L && (L.tfs.length > 1 || L.tfs.includes('H4'))) pts.push('higher-TF level');
        if (h4dir === d) pts.push('H4 with you'); if (L && lines.some(T => Math.abs(T.at(m30.length - 1) - L.price) <= 2 * L.tol)) pts.push('trendline');
        const grade = !L || /under|over/.test(type) ? 'C' : pts.length >= 4 ? 'A+' : pts.length === 3 ? 'A' : pts.length === 2 ? 'B+' : 'B';
        res.push(Object.assign(tr, { openT, type, grade, h4dir, pts, distAtr: below && a ? Math.abs(tr.open - below.price) / a : NaN }));
      }
    } catch (e) { el.innerHTML = `<div class="warn">${esc(e.message)}</div>`; btn.disabled = false; btn.textContent = 'Review my trades'; return; }
    btn.disabled = false; btn.textContent = 'Review my trades';
    this.last = res; this.render(res);
  },
  render(res) {
    const ok = res.filter(r => r.grade), group = (key, label) => {
      const by = {}; for (const r of ok) (by[r[key]] ||= []).push(r);
      return `<h3>${label}</h3><table class="stack"><thead><tr><th>${label}</th><th>Trades</th><th>Won</th><th>Net $</th><th>Avg lots</th></tr></thead><tbody>${Object.entries(by).sort((x, y) => y[1].length - x[1].length).map(([k, a]) => `<tr><td>${esc(k)}</td><td>${a.length}${a.length < 20 ? ' <span class="mute">(small)</span>' : ''}</td><td>${pct(a.filter(r => r.pnl > 0).length / a.length)}</td><td class="${a.reduce((s, r) => s + r.pnl, 0) >= 0 ? 'up' : 'dn'}">${fmt(a.reduce((s, r) => s + r.pnl, 0), 2)}</td><td>${fmt(a.reduce((s, r) => s + r.lots, 0) / a.length, 1)}</td></tr>`).join('')}</tbody></table>`;
    };
    const h4 = r => r.h4dir === r.dir ? 'With the H4 trend' : r.h4dir === -r.dir ? 'Against the H4 trend' : 'H4 flat';
    ok.forEach(r => (r.h4label = h4(r)));
    const skipped = res.length - ok.length;
    $('#rvOut').innerHTML = `<div class="card"><p><b>${ok.length} trades checked</b>${skipped ? `, ${skipped} skipped (market or open time not found)` : ''}. Open times are estimated from Deriv's 1-minute candles, and levels use only candles that had closed before each entry.</p>
      ${group('type', 'Where you entered')}${group('grade', 'Setup grade at entry')}${group('h4label', 'H4 trend')}
      <h3>Every trade</h3><table class="stack"><thead><tr><th>Opened (UTC)</th><th>Market</th><th>Lots</th><th>Entry</th><th>Grade</th><th>Why</th><th>Result</th></tr></thead><tbody>${ok.slice().reverse().map(r => `<tr><td>${ts(r.openT)}</td><td>${esc(r.name)}</td><td>${r.lots}</td><td>${esc(r.type)}</td><td>${r.grade}</td><td>${esc(r.pts.join(', ') || '–')}</td><td class="${r.pnl > 0 ? 'up' : 'dn'}">${fmt(r.pnl, 2)} (${fmt(r.pts, 1)} pts)</td></tr>`).join('')}</tbody></table>
      <button id="rvCsv">Export review CSV</button></div>`;
    $('#rvCsv').onclick = () => exportCsv('trade-review.csv', ['opened_utc', 'closed_utc', 'market', 'side', 'lots', 'open', 'close', 'profit', 'points', 'entry_type', 'grade', 'confluence', 'h4'], ok.map(r => [new Date(r.openT * 1000).toISOString(), new Date(r.t * 1000).toISOString(), r.name, r.dir > 0 ? 'buy' : 'sell', r.lots, r.open, r.close, r.pnl, +r.pts.toFixed(3), r.type, r.grade, r.pts.join('; '), r.h4label]));
  }
};

// ---------------- Today: plain-English summary ----------------
const Today = {
  busy: false, plans: {},
  async render() {
    if (this.busy) return; this.busy = true;
    try {
      // 1. Am I allowed to trade right now?
      const d = Risk.day(), r = load('risk', {}), start = d.start || +r.rBal || 0, pnl = d.trades.reduce((a, t) => a + t.v, 0);
      const lastLoss = [...d.trades].reverse().find(t => t.v < 0), coolLeft = lastLoss ? lastLoss.t + (+r.dCool || 15) * 60000 - Date.now() : 0;
      const lossLeft = start * (+r.dLoss || 6) / 100 + pnl;
      let head, cls;
      if (D.status !== 'online') { head = 'Connecting to Deriv…'; cls = 'warn'; }
      else if (dayLocked()) { head = pnl < 0 ? 'Stop for today. You hit your loss limit. Close MT5, come back tomorrow.' : 'Target hit. Take some profit out and stop for today.'; cls = 'stop'; }
      else if (coolLeft > 0) { head = `Take a break: ${Math.ceil(coolLeft / 60000)} more minutes after your last loss.`; cls = 'warn'; }
      else { head = start ? `Ready. Today: ${pnl >= 0 ? '+' : '−'}$${fmt(Math.abs(pnl), 2)}. You can lose $${fmt(Math.max(0, lossLeft), 2)} more before you stop.` : 'Ready. Set your balance in the Risk tab so I can size your trades.'; cls = 'go'; }
      $('#tdStatus').innerHTML = `<div class="${cls}">${esc(head)}</div>`;
      // 2. One card per market: what to do
      const syms = (AL.syms().length ? AL.syms() : S.selected).filter(s => S.selected.includes(s));
      const cards = [];
      for (const sym of syms) {
        const nm = App.info(sym).name, x = Store.d[sym], q = x && x.P.length ? x.P[x.P.length - 1] : null, kind = App.info(sym).kind;
        const D0 = AL.data[sym]; let mood = '';
        if (D0 && x && x.P.length > 4000) { const W = x.P.slice(-4000); mood = Evolve.regimeName(Evolve.regimeAt(Evolve.tickFeatures(W, D0.u), W.length - 1, D0.thr), false); }
        const rk = riskOpt(), spikePts = kind === 'crash' && /300/.test(nm) ? 25 : 15, lot = Risk.lot(rk.balance, rk.riskPct, spikePts, rk.pv, rk.minLot, rk.lotStep);
        let say = 'No trade. Wait.', why = 'Nothing lines up right now. Waiting is a position too.', kindCls = 'wait';
        const side = kind === 'boom' ? 'SELL' : 'BUY';
        const fresh = AL.entries.find(e => e.sym === sym && e.state === 'open' && Date.now() - e.t < 30 * 60000);
        const sig = (Signals.st[sym] && Signals.st[sym].open || []).find(g => g.grade !== 'Unvalidated' && g.state !== 'closed');
        if (dayLocked()) { say = 'Done for today.'; why = 'You hit your daily limit.'; }
        else if (fresh) { say = `${fresh.side} now`; kindCls = fresh.side === 'BUY' ? 'buy' : 'sell'; why = `Proven strategy (${fresh.grade}): entry about ${fmt(fresh.entry, 2)}, stop ${fmt(fresh.stop, 2)}, target ${fmt(fresh.tp, 2)}, ${fresh.lot} lots.`; }
        else if (sig) { say = `${sig.dir > 0 ? 'BUY' : 'SELL'} now`; kindCls = sig.dir > 0 ? 'buy' : 'sell'; why = `Proven strategy (${sig.grade}): ${sig.name}. Target +${fmt(sig.tpPts, 2)} pts, stop ${fmt(sig.slPts, 2)} pts.`; }
        else {
          let p = this.plans[sym]; if (!p || Date.now() - p.t > 60000) { try { p = this.plans[sym] = { t: Date.now(), v: await Plan.build(sym) }; } catch { p = null; } }
          const best = p && p.v && p.v.setups ? p.v.setups.filter(u => ['A+', 'A', 'B+'].includes(u.grade)).sort((a, b) => ['A+', 'A', 'B+'].indexOf(a.grade) - ['A+', 'A', 'B+'].indexOf(b.grade))[0] : null;
          if (best) {
            const trig = /TRIGGERED|in the zone/.test(best.live);
            say = trig ? `Possible ${side} (grade ${best.grade})` : `Get ready: ${side} near ${fmt(best.entry, 2)}`; kindCls = trig ? (side === 'BUY' ? 'buy' : 'sell') : 'wait';
            why = `${best.type}. ${best.trigger} Target ${fmt(best.tp, 2)}, get out below ${fmt(best.exit, 2)}. From your levels, not yet proven by Auto-Lab.`;
          }
        }
        cards.push(`<div class="card td ${kindCls}"><div class="row" style="justify-content:space-between;margin:0"><b>${esc(nm)}</b><span class="mute">${q != null ? q : '–'}</span></div>
          <div class="say">${esc(say)}</div><div>${esc(why)}</div>
          <div class="mute" style="margin-top:6px">${mood ? `Market feels: ${esc(mood)}. ` : ''}Max lot for you: ${lot.ok ? lot.lot : 'account too small for this market'}.</div></div>`);
      }
      $('#tdMarkets').innerHTML = cards.join('') || '<div class="card mute">Pick markets in Settings (More ▸ Settings).</div>';
      // 3. Auto-Lab in one line
      const st = Object.values(AL.st), tried = st.reduce((a, j) => a + (j.tried || 0), 0), live = st.filter(j => j.armed && !((j.benchedUntil || 0) > Date.now())), benched = st.filter(j => (j.benchedUntil || 0) > Date.now());
      $('#tdLab').innerHTML = `<b>Auto-Lab</b><p style="margin:6px 0 0">${!S.alOn ? 'Switched off. Open Auto-Lab and tap Start so it keeps testing while the app is open.' : live.length ? `${live.length} strategy${live.length > 1 ? ' setups are' : ' is'} proven and sending entries: ${esc(live.map(j => `${Evolve.FAMILY_NAMES[j.fam]} on ${App.info(j.sym).name}`).join(', '))}.` : `Still learning. ${tried.toLocaleString()} ideas tested, none proven yet. That's normal early on, and it won't send entries until something passes on unseen data.`}${benched.length ? ` ${benched.length} benched for losing lately.` : ''}</p>`;
    } catch (e) { log('Today: ' + e.message); }
    this.busy = false;
  }
};
setInterval(() => { if (UI.tab === 'today' && !document.hidden) Today.render(); }, 15000);

// ---------------- Auto-Lab: evolving strategy search with an exam on unseen data ----------------
const AL = {
  MARKETS: ['Crash 300', 'Crash 500', 'Crash 600', 'Crash 900', 'Boom 600', 'Boom 900'],
  st: {}, data: {}, cdata: {}, next: 0, busy: false, entries: [], alerted: {},
  async init() {
    this.st = (await DB.kvGet('evo')) || {}; this.entries = load('alEntries', []);
    if (!S.alMarkets) S.alMarkets = this.MARKETS.slice();
    if (!S.pins) S.pins = [];
    if (!S.pinSeeded) { S.pinSeeded = true; S.pins.push({ id: 'c300tl', name: 'Crash 300 trendline breaks', market: 'Crash 300', fam: 'levels', params: { tf: 300, setups: 4, minGrade: 'B+', maxHold: 9 }, note: 'From your Dec 21 export: 14 of 15 won on unseen data' }); saveS(); }
    $('#alCost').value = S.alCost || 0; this.renderMarkets(); this.render();
  },
  symFor(name) { const n = name.toLowerCase(); const hit = App.symbols.find(x => x.name.toLowerCase().replace(/ index$/, '') === n); return hit ? hit.symbol : null; },
  syms() { return S.alMarkets.map(n => this.symFor(n)).filter(Boolean); },
  renderMarkets() {
    $('#alMarkets').innerHTML = this.MARKETS.map(n => `<label class="c"><input type="checkbox" data-al="${esc(n)}" ${S.alMarkets.includes(n) ? 'checked' : ''}> ${esc(n)}${this.symFor(n) ? '' : ' <span class="mute">(not found yet)</span>'}</label>`).join('');
  },
  ensureSubscribed() { let add = false; for (const s of this.syms()) if (!S.selected.includes(s)) { S.selected.push(s); add = true; } if (add) { saveS(); App.afterConnect(); } },
  toggle() { S.alOn = !S.alOn; saveS(); if (S.alOn) this.ensureSubscribed(); this.status(); },
  status() { $('#alToggle').textContent = S.alOn ? 'Pause Auto-Lab' : 'Start Auto-Lab'; const tried = Object.values(this.st).reduce((a, j) => a + (j.tried || 0), 0); $('#alStatus').textContent = S.alOn ? ` Running · ${tried.toLocaleString()} variants tested so far` : ` Paused · ${tried.toLocaleString()} variants tested so far`; },
  tickData(sym) {
    const x = Store.d[sym]; if (!x || x.P.length < 20000) return null;
    const n = Math.min(x.P.length, 200000), d = this.data[sym];
    if (d && Math.abs(d.len - x.P.length) < 10000) return d; // refresh as data grows
    const P = x.P.slice(-n), T = x.T.slice(-n), kind = App.info(sym).kind, ctx = Core.makeCtx(P, kind, 12);
    const u = Core.detectSpikes(P, kind, 12).medianMove, split = Math.floor(n * 0.7), F = Evolve.tickFeatures(P, u);
    return (this.data[sym] = { P, T, kind, ctx, u, split, F, thr: Evolve.thresholds(F, 300, split), cost: +S.alCost || 0, len: x.P.length });
  },
  async candleData(sym) {
    const d = this.cdata[sym]; if (d && Date.now() - d.t < 30 * 60000) return d;
    const byTf = {}; for (const tf of [300, 900, 1800]) byTf[tf] = (await Lv.candles(sym, tf, 3, 1800)).slice(0, -1);
    const F = {}, thr = {}; for (const tf in byTf) { const c = byTf[tf]; if (c.length < 400) continue; F[tf] = Evolve.candleFeatures(c); thr[tf] = Evolve.thresholds(F[tf], 120, Math.floor(c.length * 0.7)); }
    return (this.cdata[sym] = { cost: +S.alCost || 0, t: Date.now(), byTf, F, thr, dir: App.info(sym).kind === 'boom' ? -1 : 1, risk: riskOpt(), lv: Lv.opt(), caches: {} });
  },
  async pinStep() {
    if (D.status !== 'online' || this.pinBusy) return; this.pinBusy = true;
    try {
      const keep = new Set();
      for (const pin of S.pins || []) {
        const sym = this.symFor(pin.market); if (!sym) continue;
        const key = `${sym}|${pin.fam}|pin:${pin.id}`; keep.add(key);
        const st = (this.st[key] ||= { sym, fam: pin.fam }); Object.assign(st, { key, pin: pin.id, name: pin.name, follow: true, examParams: pin.params, examTf: pin.params.tf, tried: 0, candle: true });
        try {
          const D0 = await this.candleData(sym); D0.cost = +S.alCost || 0;
          const t = Evolve.evalCandle(Core, D0, pin.fam, pin.params, 'test');
          st.exam = Evolve.exam(Core, t.R, t.times, riskOpt().riskPct);
          st.examTrades = (t.res ? t.res.trades : []).map(x => ({ t0: x.t0, t1: x.t1, dir: D0.dir, entry: x.entry, exit: x.exit, stop: x.stop, tp: x.tp, why: x.why, R: x.R, type: x.type, grade: x.grade })).slice(-200);
          st.note = 'Saved strategy: fixed settings, checked on the newest 30% of candles';
        } catch (e) { st.note = 'Could not check: ' + e.message; }
      }
      for (const k in this.st) if (this.st[k].pin && !keep.has(k)) delete this.st[k];
      await DB.kvSet('evo', this.st); if (UI.tab === 'auto') this.render();
    } finally { this.pinBusy = false; }
  },
  savePin(key) {
    const s = this.st[key]; if (!s || !s.examParams) return;
    const id = Date.now().toString(36), mk = App.info(s.sym).name.replace(/ Index$/, '');
    const p = s.examParams, what = s.fam === 'levels' ? ['dip', 'breakout', 'trendline'].filter((_, i) => p.setups & (1 << i)).join(' + ') : p.pattern;
    S.pins.push({ id, name: `${mk} ${what} (saved ${new Date().toLocaleDateString()})`, market: mk, fam: s.fam, params: JSON.parse(JSON.stringify(p)) }); saveS();
    toast('Saved. It will keep these exact settings and send you its entries.'); this.pinStep();
  },
  unpin(id) { S.pins = (S.pins || []).filter(x => x.id !== id); saveS(); this.pinStep(); },
  jobs() { const out = []; for (const s of this.syms()) for (const f of [...Evolve.TICK_FAMILIES, 'levels', 'pattern']) out.push([s, f]); return out; },
  async step() {
    if (!S.alOn || this.busy || document.hidden || D.status !== 'online') return;
    const jobs = this.jobs(); if (!jobs.length) return;
    this.busy = true;
    try {
      for (let tries = 0; tries < jobs.length; tries++) {
        const [sym, fam] = jobs[this.next++ % jobs.length], key = sym + '|' + fam, st = (this.st[key] ||= { sym, fam });
        const isTick = Evolve.TICK_FAMILIES.includes(fam);
        let train, test, trainFull, regOf, featOf, isCandle = !isTick, Dc = null;
        if (isTick) { const D0 = this.tickData(sym); if (!D0) continue; D0.cost = +S.alCost || 0; if (D0.T[D0.P.length - 1] - D0.T[D0.split] < 5 * 86400) st.note = 'Exam needs 5+ days of stored ticks to judge day-to-day consistency'; else st.note = ''; train = p => Evolve.evalTick(Core, D0, fam, p, 0, D0.split).R; test = p => Evolve.evalTick(Core, D0, fam, p, D0.split, D0.P.length); trainFull = p => Evolve.evalTick(Core, D0, fam, p, 0, D0.split); regOf = (p, i) => Evolve.regimeAt(D0.F, i, D0.thr); featOf = (p, i) => Evolve.tickFeat(D0, Math.max(0, i - 1)); st.thr = D0.thr; st.dataNote = `${D0.P.length.toLocaleString()} ticks`; }
        else { const D0 = await this.candleData(sym); D0.cost = +S.alCost || 0; Dc = D0; train = p => Evolve.evalCandle(Core, D0, fam, p, 'train').R; test = p => Evolve.evalCandle(Core, D0, fam, p, 'test'); trainFull = p => Evolve.evalCandle(Core, D0, fam, p, 'train'); regOf = (p, i) => D0.F[p.tf] ? Evolve.regimeAt(D0.F[p.tf], i, D0.thr[p.tf]) : 0; featOf = (p, i) => Evolve.candleFeat(D0.byTf[p.tf], D0.F[p.tf], Math.max(1, i - 1)); st.dataNote = 'Deriv candles M5/M15/M30'; }
        { const cost = +S.alCost || 0; if (st.costAt !== cost) { st.pop = (st.pop || []).map(z => ({ params: z.params })); st.best = null; delete st.exam; st.armed = false; st.trial = false; st.costAt = cost; } }
        Evolve.generation(st, fam, train, { minTrades: isTick ? 40 : 25 });
        st.updated = Date.now();
        if (st.best && (st.gen % 3 === 0 || !st.exam)) { // the exam, on data the search never touched
          const p = st.best.params, tr = trainFull(p), trRegs = tr.idx.map(i => regOf(p, i));
          { const m = Core.metrics(tr.R.map(v => ({ pnl: v }))), f = Evolve.fitness(tr.R, isTick ? 40 : 25); Object.assign(st.best, { meanR: m.ev, n: m.n, win: m.winRate ? m.winRate.p : NaN, fit: f.fit }); } // training numbers always fresh, with today's spread and data
          const table = Evolve.regimeTable(tr.R, trRegs), allowed = Evolve.allowedFrom(table);
          const t = test(p), teRegs = t.idx.map(i => regOf(p, i)), keep = teRegs.map(r => allowed.includes(r));
          const all = Evolve.exam(Core, t.R, t.times, riskOpt().riskPct);
          const filtered = Evolve.exam(Core, t.R.filter((_, i) => keep[i]), t.times.filter((_, i) => keep[i]), riskOpt().riskPct);
          // use the condition filter only if it was learned from training and it also holds on the exam
          const useFilter = allowed.length && allowed.length < Object.keys(table).length && filtered.n && (filtered.meanR > all.meanR);
          st.exam = useFilter ? filtered : all; st.examAll = all; st.allowed = useFilter ? allowed : null; st.regimeTable = table;
          // learn from the losing TRAINING trades, keep the rules only if the exam improves too
          const trKeep = trRegs.map(r => !st.allowed || st.allowed.includes(r)), trX = tr.idx.map(i => featOf(p, i)).filter((_, i) => trKeep[i]), trR = tr.R.filter((_, i) => trKeep[i]);
          const learned = trX.length >= 40 ? Evolve.learnRules(trX, trR) : { rules: [] };
          st.rules = null; st.ruleNotes = null;
          if (learned.rules.length) {
            const teX = t.idx.map(i => featOf(p, i)), base = teRegs.map(r => !st.allowed || st.allowed.includes(r));
            const k2 = base.map((k, i) => k && Evolve.passRules(learned.rules, teX[i]));
            const ex2 = Evolve.exam(Core, t.R.filter((_, i) => k2[i]), t.times.filter((_, i) => k2[i]), riskOpt().riskPct);
            if (ex2.n >= 20 && ex2.meanR > st.exam.meanR) { st.examBeforeRules = st.exam; st.exam = ex2; st.rules = learned.rules; st.ruleNotes = learned.rules.map(r => Evolve.describeRule(r, isCandle)); }
          }
          { const mask = st.rules ? t.idx.map((_, i) => (!st.allowed || st.allowed.includes(teRegs[i])) && Evolve.passRules(st.rules, featOf(p, t.idx[i]))) : t.idx.map((_, i) => !st.allowed || st.allowed.includes(teRegs[i]));
            const raw = isTick ? (t.res.trades || []).map(x => ({ t0: x.t0, t1: x.t1, dir: x.dir, entry: x.entry, exit: x.exit, stop: x.entry - x.dir * t.params.sl, tp: x.entry + x.dir * t.params.tp, why: x.outcome, R: x.pnl / t.params.sl, type: Evolve.FAMILY_NAMES[fam] }))
              : (t.res ? t.res.trades : []).map(x => ({ t0: x.t0, t1: x.t1, dir: Dc.dir, entry: x.entry, exit: x.exit, stop: x.stop, tp: x.tp, why: x.why, R: x.R, type: x.type, grade: x.grade }));
            st.examTrades = raw.filter((_, i) => mask[i]).slice(-200); st.examTf = isTick ? 0 : p.tf; }
          st.examRegimes = Evolve.regimeTable(t.R, teRegs); st.candle = isCandle; st.examParams = p; st.examAt = Date.now();
          this.applyArm(st, isTick, t);
        }
        break;
      }
      await DB.kvSet('evo', this.st);
    } catch (e) { log('Auto-Lab: ' + e.message); }
    this.busy = false; this.status(); if (UI.tab === 'auto') this.render();
  },
  applyArm(st, isTick, t) {
    const pass = ['Strong', 'Moderate'].includes(st.exam.grade), nm = App.info(st.sym).name, fn = Evolve.FAMILY_NAMES[st.fam];
    const was = !!st.armed; st.armed = pass;
    { const dg = dailyGrade(st.exam), lk = luckCheck(st), wasT = !!st.trial;
      st.trial = !pass && !isTick && !!dg && dg.g === 'A' && st.exam.n >= 10 && !!lk && lk.tail < 0.05;
      if (st.trial && !wasT) notify('sig', `TRIAL: ${fn} on ${nm}`, `Daily A and probably not luck (${lk.k}/${lk.n} won), but too few trades to trust. Alerts on, marked TRIAL. Follow on demo only.`); }
    if (isTick) {
      const vk = st.sym + '|' + st.fam, cur = App.val[vk];
      if (pass) App.val[vk] = { rules: st.rules, allowed: st.allowed, thr: st.thr, u: (this.data[st.sym] || {}).u, benchedUntil: (cur && cur.benchedUntil) || 0, grade: st.exam.grade, lastParams: t.params, oos: { n: st.exam.n, winRate: { p: st.exam.winRate }, ev: st.exam.meanR, pf: st.exam.pf }, at: Date.now(), source: 'Auto-Lab', rows: [], combos: st.tried, positiveShare: 0, cost: +S.alCost || 0, objective: 'R per trade', ticks: (this.data[st.sym] || {}).len || 0 };
      else if (cur && cur.source === 'Auto-Lab') App.val[vk] = Object.assign(cur, { grade: st.exam.grade });
      DB.kvSet('val', App.val);
    }
    if (pass && !was) notify('sig', `Auto-Lab: ${fn} passed on ${nm}`, `Exam on unseen data: ${st.exam.n} trades, ${pct(st.exam.winRate)} won, profitable on ${st.exam.posDays} of ${st.exam.days} days, about ${fmt(st.exam.avgDayPct, 1)}% a day at your risk. Live entries on.`);
    if (!pass && was) notify('sig', `Auto-Lab: ${fn} switched off on ${nm}`, `It no longer passes on the newest data (${st.exam.grade}).`);
  },
  // live entries for passed candle strategies: check the candle that just closed
  async live() {
    if (D.status === 'online' && (UI.tab === 'auto' || UI.tab === 'today')) NX.refresh();
    if (!S.alOn || D.status !== 'online' || dayLocked()) return;
    for (const st of Object.values(this.st)) {
      if (!(st.armed || st.trial || st.follow) || Evolve.TICK_FAMILIES.includes(st.fam) || (st.benchedUntil || 0) > Date.now()) continue;
      const p = st.examParams, c = await Lv.candles(st.sym, p.tf, 1, 60); if (c.length < 200) continue;
      const D1 = { byTf: { [p.tf]: c }, dir: App.info(st.sym).kind === 'boom' ? -1 : 1, risk: riskOpt(), lv: Lv.opt(), caches: {} };
      const opts = Object.assign({}, D1.risk, D1.lv, { dir: D1.dir, live: true, from: (c.length - 2) - ((c.length - 2) % 5) });
      const r = st.fam === 'levels' ? Core.levelStrategyScan(c, Object.assign(opts, { setups: ['dip', 'breakout', 'trendline'].filter((_, i) => p.setups & (1 << i)), minGrade: p.minGrade, maxHold: Math.round(p.maxHold) }))
        : Core.patternScan(c, Object.assign(opts, { pattern: p.pattern, momentum: p.momentum, atLevel: !!p.atLevel, slAtr: p.slAtr, rr: p.rr, maxHold: Math.round(p.maxHold) }));
      // an open position whose entry is the current (forming) candle = a fresh entry
      const tr = r.trades.find(t => t.i === c.length - 1) || (r.open && r.open.i === c.length - 1 ? r.open : null); if (!tr) continue;
      { const F = Evolve.candleFeatures(c), thr = (this.cdata[st.sym] || {}).thr; if (st.allowed && thr && thr[p.tf] && !st.allowed.includes(Evolve.regimeAt(F, c.length - 2, thr[p.tf]))) continue; if (st.rules && !Evolve.passRules(st.rules, Evolve.candleFeat(c, F, c.length - 2))) continue; }
      const k = `${st.sym}|${st.fam}|${c[c.length - 1].time}`; if (this.alerted[k]) continue; this.alerted[k] = 1;
      const side = D1.dir > 0 ? 'BUY' : 'SELL', nm = App.info(st.sym).name, tfn = { 300: 'M5', 900: 'M15', 1800: 'M30' }[p.tf];
      const e = { t: Date.now(), sym: st.sym, fam: st.fam, side, dir: D1.dir, entry: tr.entry, stop: tr.stop, tp: tr.tp, lot: tr.lot, tf: tfn, type: tr.type, grade: st.armed ? st.exam.grade : st.trial ? 'TRIAL' : 'FOLLOW', trial: !st.armed, name: st.name || '', state: 'open' };
      this.entries.unshift(e); this.entries = this.entries.slice(0, 50); save('alEntries', this.entries);
      notify('sig', `${st.armed ? '' : st.trial ? 'TRIAL ' : 'FOLLOW '}${side} ${nm} (${tfn})`, `${tr.type}: entry ~${fmt(tr.entry, 2)}, stop ${fmt(tr.stop, 2)}, target ${fmt(tr.tp, 2)}, ${tr.lot} lots · ${st.armed ? 'Auto-Lab ' + st.exam.grade : st.trial ? 'TRIAL · demo only' : (st.name || 'Followed') + ' · demo first'}`);
      if (UI.tab === 'auto') this.render();
    }
  },
  track(sym, q) {
    let ch = false;
    for (const e of this.entries) {
      if (e.sym !== sym || e.state !== 'open') continue;
      const d = e.dir || (e.side === 'BUY' ? 1 : -1);
      if ((q - e.stop) * d <= 0) { e.state = 'lost'; e.R = (q - e.entry) * d / Math.abs(e.entry - e.stop); ch = true; }
      else if ((q - e.tp) * d >= 0) { e.state = 'won'; e.R = (e.tp - e.entry) * d / Math.abs(e.entry - e.stop); ch = true; }
      if (ch && e.state !== 'open') this.benchCheck(sym, e.fam, this.entries.filter(x => x.sym === sym && x.fam === e.fam && x.R != null).map(x => x.R));
    }
    if (ch) { save('alEntries', this.entries); if (UI.tab === 'auto') this.render(); }
  },
  // Bench: live record of the last 15 closed entries is losing -> rest it 24h (kept, still tested)
  benchCheck(sym, fam, Rs) {
    const last = Rs.slice(0, 15); if (last.length < 10) return;
    const m = last.reduce((a, b) => a + b, 0) / last.length, st = this.st[sym + '|' + fam], v = App.val[sym + '|' + fam];
    if (m < 0) { const until = Date.now() + 86400000; if (st) st.benchedUntil = until; if (v && v.source === 'Auto-Lab') { v.benchedUntil = until; DB.kvSet('val', App.val); } DB.kvSet('evo', this.st);
      notify('sig', `Benched for 24h: ${Evolve.FAMILY_NAMES[fam]} on ${App.info(sym).name}`, `Its last ${last.length} live trades averaged ${fmt(m, 2)}R. Still being tested in the background.`); }
  },
  render() {
    const rows = Object.values(this.st).filter(s => this.syms().includes(s.sym)).sort((a, b) => (b.armed - a.armed) || ((b.exam && b.exam.meanR || -9) - (a.exam && a.exam.meanR || -9)));
    const pr = p => p ? esc(Object.entries(p).map(([k, v]) => k + ' ' + (k === 'setups' ? ['dip', 'breakout', 'trendline'].filter((_, i) => v & (1 << i)).join('+') : k === 'tf' ? ({ 300: 'M5', 900: 'M15', 1800: 'M30' }[v]) : k === 'atLevel' ? (v ? 'yes' : 'no') : v)).join(', ')) : '–';
    $('#alBoard').innerHTML = rows.length ? `<table class="stack"><thead><tr><th>Market</th><th>Strategy</th><th>Variants tried</th><th>Best settings (tp/sl in median tick moves for tick strategies)</th><th>Training</th><th>Exam on unseen data</th><th>Status and conditions</th></tr></thead><tbody>${rows.map(s => `<tr><td>${esc(App.info(s.sym).name)}</td><td>${esc(s.name || Evolve.FAMILY_NAMES[s.fam])}${s.pin ? '<br><span class="mute">saved · settings never change</span>' : ''}</td><td>${(s.tried || 0).toLocaleString()} · gen ${s.gen || 0}</td><td>${pr(s.examParams || (s.best && s.best.params))}</td><td>${s.best ? `${fmt(s.best.meanR, 3)}R/trade, ${pct(s.best.win)} won, n ${s.best.n}` : 'not enough trades yet'}</td><td>${s.exam && s.exam.n ? `${s.exam.n} trades, ${pct(s.exam.winRate)} won, ${fmt(s.exam.meanR, 3)}R/trade (${fmt(s.exam.ciR[0], 3)} to ${fmt(s.exam.ciR[1], 3)}) · profitable ${s.exam.posDays}/${s.exam.days} days · avg ${fmt(s.exam.avgDayPct, 1)}%/day, worst day ${fmt(s.exam.worstDayPct, 1)}% at ${riskOpt().riskPct}% risk${s.note ? ` · ${esc(s.note)}` : ''}` : (s.note ? esc(s.note) : '–')}</td><td><span class="chip g-${esc((s.exam && s.exam.grade || 'No').split(' ')[0])}">${(s.benchedUntil || 0) > Date.now() ? 'BENCHED 24h · ' : s.armed ? 'LIVE · ' : s.trial ? 'TRIAL (demo only) · ' : s.follow ? 'FOLLOWING · ' : ''}${esc(s.exam ? s.exam.grade : 'searching')}</span>${dailyGrade(s.exam) ? '<br>' + dailyGrade(s.exam).html : ''}${luckHtml(luckCheck(s), s.tried)}${s.examTrades && s.examTrades.length ? `<br><button class="sm" data-altr="${esc(s.key || s.sym + '|' + s.fam)}">Show its trades (${s.examTrades.length})</button>` : ''}${s.pin ? `<button class="sm" data-unpin="${esc(s.pin)}">Stop following</button>` : (['levels', 'pattern'].includes(s.fam) && s.examParams ? `<button class="sm" data-pin="${esc(s.key || s.sym + '|' + s.fam)}">Save &amp; follow these settings</button>` : '')}${s.regimeTable ? `<div class="mute" style="white-space:normal">${s.allowed ? 'Only trades in: ' + esc(s.allowed.map(r => Evolve.regimeName(r, s.candle)).join(', ')) : 'Same in all conditions'}${s.examAll && s.allowed ? ` (exam without the filter: ${fmt(s.examAll.meanR, 3)}R/trade)` : ''}${s.ruleNotes ? `<br>Learned from its losses: ${esc(s.ruleNotes.join('; '))}${s.examBeforeRules ? ` (exam ${fmt(s.examBeforeRules.meanR, 3)}R → ${fmt(s.exam.meanR, 3)}R per trade, losing streak ${s.examBeforeRules.maxLosses} → ${s.exam.maxLosses})` : ''}` : ''}</div>` : ''}</td></tr>`).join('')}</tbody></table>
      <p class="mute">R = result as a multiple of the risk taken on that trade (1R = won what was risked, −1R = lost it). A 95% win rate with a negative R average still loses money: the exam grades on R, not win rate, and a strategy only goes live if it was also profitable on at least 60% of the exam days. Daily % is what it would have made at your Risk-tab risk per trade. Many variants are tried, so even an exam pass should be confirmed by the live entries' own record.</p>` : '<div class="card mute">Nothing tested yet. Start Auto-Lab; tick strategies wait for 20,000 stored ticks per market.</div>';
    const now = this.syms().map(sym => { const D0 = this.data[sym], x = Store.d[sym]; if (!D0 || !x || x.P.length < 4000) return null; const P = x.P.slice(-4000), F = Evolve.tickFeatures(P, D0.u); return `${esc(App.info(sym).name)}: <b>${esc(Evolve.regimeName(Evolve.regimeAt(F, P.length - 1, D0.thr), false))}</b>`; }).filter(Boolean);
    $('#alBoard').querySelectorAll('[data-altr]').forEach(b => b.onclick = () => ALT.open(b.dataset.altr));
    $('#alBoard').querySelectorAll('[data-pin]').forEach(b => b.onclick = () => this.savePin(b.dataset.pin));
    $('#alBoard').querySelectorAll('[data-unpin]').forEach(b => b.onclick = () => { if (confirm('Stop following this saved strategy?')) this.unpin(b.dataset.unpin); });
    $('#alBoard').insertAdjacentHTML('afterbegin', now.length ? `<div class="card"><b>Market conditions now</b><p style="margin:6px 0 0">${now.join(' · ')}</p><p class="mute" style="margin:4px 0 0">Strategies only fire in the conditions where they made money in training and kept making it in the exam.</p></div>` : '');
    $('#alEntries').innerHTML = this.entries.length ? `<table class="stack"><thead><tr><th>Time</th><th>Market</th><th>Side</th><th>Setup</th><th>Entry / stop / target</th><th>Lots</th><th>Result</th></tr></thead><tbody>${this.entries.slice(0, 20).map(e => `<tr><td>${new Date(e.t).toLocaleString()}</td><td>${esc(App.info(e.sym).name)} ${esc(e.tf)}</td><td class="${e.side === 'BUY' ? 'up' : 'dn'}">${e.side}</td><td>${esc(e.type)} (${esc(e.grade)})</td><td>${fmt(e.entry, 2)} / ${fmt(e.stop, 2)} / ${fmt(e.tp, 2)}</td><td>${e.lot}</td><td class="${e.state === 'won' ? 'up' : e.state === 'lost' ? 'dn' : ''}">${esc(e.state || 'open')}${e.R != null ? ' ' + fmt(e.R, 2) + 'R' : ''}</td></tr>`).join('')}</tbody></table><p class="mute">Tick-strategy entries from passed strategies show on the Dashboard and as phone alerts.</p>` : '<span class="mute">None yet. Entries appear only from strategies that passed the exam.</span>';
    this.status();
  }
};
setInterval(() => AL.step(), 5000);
setInterval(() => AL.pinStep(), 300000); setTimeout(() => AL.pinStep(), 8000);
setInterval(() => AL.live(), 60000);

// ---------------- Research tab (tick-level maths) ----------------
const Res = {
  hist: [], last: null, lastPred: null,
  async init() { this.hist = (await DB.kvGet('research')) || []; this.renderHist(); },
  data(sym) { const x = Store.d[sym]; return x && x.P.length ? { P: x.P, T: x.T } : null; },
  async run(silent) {
    const sym = $('#resSym').value, d = this.data(sym), kind = App.info(sym).kind;
    if (!d || d.P.length < 20000) { $('#resOut').innerHTML = '<div class="warn">Need at least 20,000 stored ticks for this market. Keep the app open, or tap "Load older ticks" on Markets.</div>'; return; }
    $('#resStatus').textContent = `Analysing ${d.P.length.toLocaleString()} ticks…`; await new Promise(r => setTimeout(r, 30));
    const r = Research.fullReport(d.P, d.T, kind); r.sym = sym; r.at = Date.now(); this.last = r;
    const findings = this.findings(r); r.findings = findings;
    this.render(r); $('#resStatus').textContent = '';
    const prev = [...this.hist].reverse().find(h => h.sym === sym);
    this.hist.push({ sym, at: r.at, ticks: r.n, from: r.from, to: r.to, findings: findings.map(f => f.key), summary: findings.length ? findings.map(f => f.title).join('; ') : 'No significant dependence' });
    this.hist = this.hist.slice(-60); DB.kvSet('research', this.hist); this.renderHist();
    if (prev) { const gone = prev.findings.filter(k => !findings.some(f => f.key === k)), added = findings.filter(f => !prev.findings.includes(f.key));
      if (gone.length) notify('conn', `${App.info(sym).name}: a finding no longer holds`, gone.join(', ') + ' is not significant on the newer data');
      if (added.length && silent) notify('conn', `${App.info(sym).name}: new statistical finding`, added.map(f => f.title).join('; ') + ' — check it out of sample before trusting it'); }
    this.lastTicks = this.lastTicks || {}; this.lastTicks[sym] = d.P.length;
  },
  // Only results that pass a strict threshold (p < 0.001, many tests are run) count as findings.
  findings(r) {
    const f = [], add = (key, title, ok) => ok && f.push({ key, title });
    add('acf', 'Tick moves correlated with earlier moves (Ljung-Box)', r.randomness.ljungBox.p < 0.001);
    add('runs', 'Up/down sequence not random (runs test)', r.randomness.runs.p < 0.001);
    r.randomness.cond.forEach(c => add('cond' + c.k, `Next move depends on the last ${c.k} move${c.k > 1 ? 's' : ''}`, c.p < 0.001));
    add('volclus', 'Volatility clusters (big moves follow big moves)', r.volClustering.ljungBox.p < 0.001);
    if (r.intervals && !r.intervals.insufficient) add('intervals', 'Spike gaps are not memoryless', !r.intervals.best.startsWith('Geometric'));
    if (r.poisson) add('poisson', 'Spikes bunch together more or less than chance', r.poisson.p < 0.001);
    add('structural', 'Behaviour changed between the older and newer half', r.structural.distShift.p < 0.001);
    add('digits', 'Last-digit bias', r.digits.lastP < 0.001);
    return f;
  },
  render(r) {
    const nm = esc(App.info(r.sym).name), f4 = v => isFinite(v) ? (+v).toPrecision(4) : '–', pv = p => p < 0.0001 ? '<0.0001' : fmt(p, 4);
    const verdict = p => p < 0.001 ? '<b class="acc">significant</b>' : p < 0.05 ? 'weak (not significant after many tests)' : 'consistent with random';
    const bars = (arr, band) => arr.map((v, i) => `<div class="bar"><span class="t">lag ${i + 1}</span><span class="b"><i style="width:${Math.min(100, Math.abs(v) / Math.max(band * 3, 1e-9) * 100)}%;background:${Math.abs(v) > band ? 'var(--acc)' : 'var(--blue)'}"></i><u style="left:${100 / 3}%"></u></span><span class="v">${v >= 0 ? '+' : ''}${v.toFixed(4)}</span></div>`).join('');
    const tbl = (head, rows) => `<table class="stack"><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    const R = r.randomness, D = r.distribution, I = r.intervals;
    $('#resOut').innerHTML = `<div class="${r.findings.length ? 'warn' : 'go'}">${nm}: ${r.n.toLocaleString()} ticks, ${ts(r.from)} → ${ts(r.to)}. ${r.findings.length ? `${r.findings.length} statistical finding${r.findings.length > 1 ? 's' : ''}: ${esc(r.findings.map(x => x.title).join('; '))}. A finding is not an edge until it predicts out of sample: run predictions below.` : 'No significant dependence found. The tick moves behave like independent random draws, which is what a well-built generator should look like.'}</div>
    <div class="card"><h3 style="margin-top:0">A. Is each tick independent of the last?</h3>
      <p>Ljung-Box (20 lags): p = ${pv(R.ljungBox.p)}, ${verdict(R.ljungBox.p)}. Runs test: ${R.runs.runs.toLocaleString()} runs vs ${Math.round(R.runs.expected).toLocaleString()} expected, p = ${pv(R.runs.p)}, ${verdict(R.runs.p)}.</p>
      <p class="mute">Autocorrelation of calm-tick moves (spikes removed). The yellow mark is the 95% noise band; bars past it in yellow are outside it, and about 1 in 20 will be by pure chance.</p>${bars(R.acf, R.band)}
      <p class="mute">Partial autocorrelation lags 1–5: ${R.pacf.slice(0, 5).map(v => v.toFixed(4)).join(', ')}</p>
      ${R.cond.map(c => `<h3>After the last ${c.k} move${c.k > 1 ? 's' : ''} (U = up, D = down): chance the next is up. p = ${pv(c.p)}, ${verdict(c.p)}</h3>${tbl(['Pattern', 'Next up', '95% range', 'Cases'], c.rows.map(x => [x.pattern, pct(x.p), `${pct(x.lo)}–${pct(x.hi)}`, x.n.toLocaleString()]))}`).join('')}
    </div>
    <div class="card"><h3 style="margin-top:0">B. Size of calm tick moves</h3>
      ${tbl(['Mean', 'Median', 'SD', 'Skew', 'Excess kurtosis', 'Distinct sizes'], [[f4(D.moments.mean), f4(D.moments.median), f4(D.moments.sd), f4(D.moments.skew), f4(D.moments.kurtosis), D.distinctValues.toLocaleString()]])}
      <p class="mute">Lower AIC fits better. KS p above 0.05 means the shape can't be told apart from that model (p is optimistic when parameters are estimated from the same data).</p>
      ${tbl(['Model', 'Parameters', 'AIC', 'KS distance', 'KS p'], D.models.map(m => [m.name, esc(m.params), Math.round(m.aic).toLocaleString(), m.ks.toFixed(4), pv(m.ksP)]))}
    </div>
    ${I && !I.insufficient ? `<div class="card"><h3 style="margin-top:0">C. Gaps between spikes</h3>
      <p>${I.count.toLocaleString()} spikes (moves bigger than ${fmt(I.threshold, 2)} pts). Gap: mean ${f4(I.moments.mean)}, median ${f4(I.moments.median)}, min ${I.moments.min}, max ${I.moments.max} ticks. Dispersion ${fmt(I.dispersion, 2)} (1.0 = no memory). Best model: <b>${esc(I.best)}</b>.</p>
      ${tbl(['Model', 'Parameters', 'AIC'], I.models.map(m => [esc(m.name), esc(m.params), Math.round(m.aic).toLocaleString()]))}
      ${r.poisson ? `<p class="mute">Spikes per ${r.poisson.window.toLocaleString()} ticks: mean ${fmt(r.poisson.mean, 2)}, variance ${fmt(r.poisson.variance, 2)} (equal for a Poisson process), p = ${pv(r.poisson.p)}, ${verdict(r.poisson.p)}.</p>` : ''}
      <p class="mute">${esc(I.note)} For the chance of a spike in the next N ticks, see Run predictions.</p></div>` : ''}
    <div class="card"><h3 style="margin-top:0">D. Streaks, reversals, clustering, changes</h3>
      ${tbl(['Direction', 'Runs', 'Average length', 'Longest', 'Fits a no-memory streak pattern?'], Object.entries(r.streaks).map(([k, v]) => [k === 'U' ? 'Up streaks' : 'Down streaks', v.runs.toLocaleString(), fmt(v.mean, 2), v.longest, v.p > 0.001 ? `yes (p ${pv(v.p)})` : `<b class="acc">no</b> (p ${pv(v.p)})`]))}
      <p>Volatility clustering (do big moves follow big moves?): p = ${pv(r.volClustering.ljungBox.p)}, ${verdict(r.volClustering.ljungBox.p)}.</p>
      <p>Older half vs newer half: average move z = ${fmt(r.structural.meanShift.z, 2)} (p ${pv(r.structural.meanShift.p)}), volatility ratio ${fmt(r.structural.volRatio, 3)}, shape change p = ${pv(r.structural.distShift.p)}, ${verdict(r.structural.distShift.p)}.</p></div>
    <div class="card"><h3 style="margin-top:0">E. Price digits</h3>
      <p>Last digit (at ${r.digits.decimals} decimals) vs perfectly even: p = ${pv(r.digits.lastP)}, ${verdict(r.digits.lastP)}. Last two digits: p = ${pv(r.digits.twoP)}. Same last digit twice in a row: ${pct(r.digits.repeatRate)} vs 10% expected (p ${pv(r.digits.repeatP)}).</p>
      ${r.digits.last.map((c, i) => `<div class="bar"><span class="t">digit ${i}</span><span class="b"><i style="width:${c / Math.max(...r.digits.last) * 100}%"></i><u style="left:${r.digits.n / 10 / Math.max(...r.digits.last) * 100}%"></u></span><span class="v">${pct(c / r.digits.n)}</span></div>`).join('')}
      <p class="mute">Prices on a fixed grid can show uneven last digits for boring reasons (rounding, drift step size). Even a real bias is useless unless it predicts the next digit out of sample.</p></div>`;
  },
  async predict() {
    const sym = $('#resSym').value, d = this.data(sym), kind = App.info(sym).kind, H = +$('#resH').value;
    if (!d || d.P.length < 20000) { $('#resPredOut').innerHTML = '<div class="warn">Need at least 20,000 stored ticks.</div>'; return; }
    $('#resStatus').textContent = `Training and testing models on ${d.P.length.toLocaleString()} ticks, ${H}-tick horizon…`; await new Promise(r => setTimeout(r, 30));
    const P = d.P.slice(-300000), dir = Research.directionModels(P, kind, H), sp = kind ? Research.spikeModels(P, kind, H) : null, rg = Research.rangeAhead(P, H);
    this.lastPred = { sym, H, dir, sp, rg, at: Date.now() };
    $('#resStatus').textContent = '';
    const tbl = (head, rows) => `<table class="stack"><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    const mrow = (m, now) => [esc(m.name), now != null ? pct(now) : '–', pct(m.accuracy), m.logLoss.toFixed(4), m.brier.toFixed(4), m.name === 'Historical frequency' ? 'baseline' : (m.beatsBaseline ? `<b class="up">yes</b> (z ${fmt(m.gainZ, 1)})` : `no (z ${fmt(m.gainZ, 1)})`)];
    const nm = esc(App.info(sym).name), anyDir = dir.best, anySp = sp && !sp.insufficient && sp.best;
    $('#resPredOut').innerHTML = `<div class="${anyDir || anySp ? 'warn' : 'stop'}">${anyDir || anySp ? `Something beat the baseline on unseen ticks: ${esc([anyDir && anyDir.name + ' (direction)', anySp && anySp.name + ' (spike)'].filter(Boolean).join(', '))}. Re-run on fresh data before relying on it; one pass can be luck.` : `No model predicts ${nm} better than its plain historical frequency over the next ${H} tick${H > 1 ? 's' : ''}. The evidence does not support a reliable prediction.`}</div>
      <div class="card"><h3 style="margin-top:0">Price up after ${H} tick${H > 1 ? 's' : ''}?</h3>
      <p class="mute">Trained on ${dir.trainTicks.toLocaleString()} older ticks, tested on ${dir.testTicks.toLocaleString()} newer ones. "Now" is each model's probability for the current moment. Lower log loss and Brier are better. "Beats baseline" needs z above 2.6 with errors measured in blocks of ticks.</p>
      ${tbl(['Model', 'Now: chance up', 'Test accuracy', 'Log loss', 'Brier', 'Beats baseline?'], dir.models.map(m => mrow(m, m.name === 'Coin flip (50%)' ? 0.5 : dir.now[m.name])))}
      <p>Historical frequency: up ${pct(dir.baseUp)} of the time over ${H} tick${H > 1 ? 's' : ''}, down ${pct(1 - dir.baseUp)}.</p></div>
      ${sp ? (sp.insufficient ? '<div class="warn">Not enough spikes to model yet.</div>' : `<div class="card"><h3 style="margin-top:0">Spike within the next ${H} tick${H > 1 ? 's' : ''}?</h3>
      <p>Right now: ${sp.ageNow.toLocaleString()} ticks since the last spike. On the unseen ticks, a spike came within ${H} ticks ${pct(sp.testFrequency.p)} of the time (${pct(sp.testFrequency.lo)}–${pct(sp.testFrequency.hi)}).</p>
      ${tbl(['Model', 'Now: chance of spike', 'Log loss', 'Brier', 'Beats baseline?'], sp.models.map(m => { const r = mrow(m, sp.now[m.name]); r.splice(2, 1); return r; }))}
      <p class="mute">Calibration of the age-based model (predicted vs what happened): ${sp.models.find(m => m.name.startsWith('Age')).calibration.map(c => `${pct(c.predicted)}→${pct(c.actual)}`).join(' · ')}</p></div>`) : ''}
      <div class="card"><h3 style="margin-top:0">Where price usually is ${H} tick${H > 1 ? 's' : ''} later</h3>
      ${tbl(['5%', '25%', 'Median', '75%', '95%'], [[rg.q05, rg.q25, rg.q50, rg.q75, rg.q95].map(v => (v >= 0 ? '+' : '') + fmt(v, 3) + ' pts')])}
      <p class="mute">From ${rg.n.toLocaleString()} past ${H}-tick windows. This is a historical frequency, not a forecast of this moment.</p></div>`;
    this.hist.push({ sym, at: Date.now(), ticks: P.length, kind: 'prediction', H, summary: anyDir || anySp ? 'Model beat baseline: ' + [anyDir && anyDir.name, anySp && anySp.name].filter(Boolean).join(', ') : `No model beat baseline (${H}-tick)`, findings: [] });
    DB.kvSet('research', this.hist); this.renderHist();
  },
  async cycles() {
    const sym = $('#resSym').value, d = this.data(sym), kind = App.info(sym).kind, nm = esc(App.info(sym).name), btn = $('#cyRun');
    if (!d || d.P.length < 20000) { $('#cyOut').innerHTML = '<div class="warn">Need at least 20,000 stored ticks for this market.</div>'; return; }
    btn.disabled = true; btn.textContent = 'Working…'; await new Promise(r => setTimeout(r, 30));
    try {
      const P = d.P, T = d.T, hrs = Research.timeBuckets(P, T, kind, 'hour'), wk = Research.timeBuckets(P, T, kind, 'day'), rh = kind ? Research.rhythm(P, T, kind) : null, dp = kind ? Research.driftPersistence(P, kind, 100) : null;
      let c; try { c = (await Lv.candles(sym, +$('#cyTf').value, 3, 600)).slice(0, -1); } catch { c = Core.candles(P, T, +$('#cyTf').value); }
      const cs = c.length > 200 ? Research.candleSequences(c, 3) : null;
      const yes = p => p < 0.01, pv = p => !isFinite(p) ? '–' : p < 0.0001 ? '<0.0001' : fmt(p, 4);
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], hoursSeen = hrs.covered;
      const maxRate = Math.max(...hrs.rows.map(r => r.spikeRate).filter(isFinite));
      const found = [];
      if (yes(hrs.spikeP)) found.push('spike rate changes with the hour'); if (yes(hrs.driftP)) found.push('drift speed changes with the hour');
      if (wk.covered >= 5 && yes(wk.spikeP)) found.push('spike rate changes by weekday');
      if (rh && rh.ljungBox.p < 0.01) found.push('spikes follow a repeating rhythm');
      if (dp && dp.p < 0.01 && dp.z > 0) found.push('a strong drift tends to keep drifting');
      if (cs && cs.any) found.push('some candle sequences predict the next candle');
      $('#cyOut').innerHTML = `<div class="${found.length ? 'warn' : 'go'}">${nm}: ${found.length ? `Possible: ${esc(found.join('; '))}. Check it holds on newer data before relying on it.` : 'No cycles or patterns stand out from chance. Timing and candle shapes don\'t tell you what comes next here.'}</div>
      <div class="card"><h3 style="margin-top:0">"Can you feel the drift?"</h3>${dp ? `<p>Splitting ${dp.windows.toLocaleString()} windows of ${dp.W} ticks by how strongly price drifted (spikes left out), then looking at the next ${dp.W} ticks:</p>
        <table class="stack"><thead><tr><th>Last ${dp.W} ticks drifted</th><th>Next ${dp.W} ticks: average drift</th><th>Spike in the next ${dp.W}</th></tr></thead><tbody>${[['Weakly', dp.slow], ['Normally', dp.normal], ['Strongly', dp.fast]].map(([l, g]) => `<tr><td>${l}</td><td>${fmt(g.nextDrift, 3)} pts (±${fmt(1.96 * g.se, 3)})</td><td>${pct(g.spikeChance.p)} (${pct(g.spikeChance.lo)}–${pct(g.spikeChance.hi)})</td></tr>`).join('')}</tbody></table>
        <p><b>${dp.p < 0.01 && dp.z > 0 ? 'Yes: after a strong drift, the next stretch drifted more on average.' : dp.p < 0.01 ? 'The opposite: a strong drift tended to be followed by a weaker one.' : 'No: how strongly it just drifted says nothing about the next stretch.'}</b> (p = ${pv(dp.p)})</p>` : '<p class="mute">Not enough data yet.</p>'}</div>
      <div class="card"><h3 style="margin-top:0">Time of day (UTC)</h3><p>Spike rate by hour: ${yes(hrs.spikeP) ? '<b class="acc">uneven</b>' : 'even, within chance'} (p ${pv(hrs.spikeP)}). Drift by hour: ${yes(hrs.driftP) ? '<b class="acc">uneven</b>' : 'even, within chance'} (p ${pv(hrs.driftP)}). ${hoursSeen < 24 ? `Only ${hoursSeen} of 24 hours have data so far.` : ''}</p>
        ${hrs.rows.filter(r => r.ticks).map(r => `<div class="bar"><span class="t">${String(r.bucket).padStart(2, '0')}:00</span><span class="b"><i style="width:${r.spikeRate / maxRate * 100}%"></i></span><span class="v">1 spike / ${Math.round(1 / r.spikeRate)} ticks</span></div>`).join('')}</div>
      <div class="card"><h3 style="margin-top:0">Day of week</h3><p>${wk.covered < 5 ? `Only ${wk.covered} weekday${wk.covered > 1 ? 's' : ''} of data so far; needs a week or more.` : `Spike rate by weekday: ${yes(wk.spikeP) ? '<b class="acc">uneven</b>' : 'even, within chance'} (p ${pv(wk.spikeP)}).`}</p>
        ${wk.rows.filter(r => r.ticks).map(r => `<div class="bar"><span class="t">${days[r.bucket]}</span><span class="b"><i style="width:${r.spikeRate / Math.max(...wk.rows.map(x => x.spikeRate).filter(isFinite)) * 100}%"></i></span><span class="v">1 / ${Math.round(1 / r.spikeRate)} ticks</span></div>`).join('')}</div>
      <div class="card"><h3 style="margin-top:0">Repeating rhythm</h3>${rh ? `<p>Spikes per minute over ${rh.minutes.toLocaleString()} minutes, checked for repeats every 1–120 minutes: ${rh.ljungBox.p < 0.01 ? '<b class="acc">a rhythm shows up</b>' : 'no rhythm beyond chance'} (p ${pv(rh.ljungBox.p)}). Strongest repeats: ${rh.top.map(t => `every ${t.lag} min (${t.r >= 0 ? '+' : ''}${t.r.toFixed(3)})`).join(', ')}; anything inside ±${rh.band.toFixed(3)} is noise.</p>` : '<p class="mute">Needs 10+ hours of continuous ticks.</p>'}</div>
      ${cs ? `<div class="card"><h3 style="margin-top:0">Candle-sequence patterns (${esc($('#cyTf').selectedOptions[0].textContent)})</h3><p>For every shape of 3 candles (U = up candle, D = down candle), how often the next candle was up. Normally: ${pct(cs.baseUp)}. ${cs.any ? '<b class="acc">Some shapes stand out</b> (highlighted).' : 'No shape beats chance once all 8 are tested.'}</p>
        <table class="stack"><thead><tr><th>Last 3 candles</th><th>Next candle up</th><th>95% range</th><th>Times seen</th><th>Real or chance?</th></tr></thead><tbody>${cs.rows.map(r => `<tr><td>${r.pattern}</td><td>${pct(r.p)}</td><td>${pct(r.lo)}–${pct(r.hi)}</td><td>${r.n}</td><td>${r.p < 0.01 && r.n >= 30 ? '<b class="acc">stands out</b>' : 'chance'}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
    } catch (e) { $('#cyOut').innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
    btn.disabled = false; btn.textContent = 'Find cycles & patterns';
  },
  renderHist() {
    const el = $('#resHist'); if (!el) return;
    el.innerHTML = this.hist.length ? `<table class="stack"><thead><tr><th>When</th><th>Market</th><th>Ticks</th><th>Result</th></tr></thead><tbody>${[...this.hist].reverse().slice(0, 30).map(h => `<tr><td>${new Date(h.at).toLocaleString()}</td><td>${esc(App.info(h.sym).name)}</td><td>${h.ticks.toLocaleString()}</td><td>${esc(h.summary)}</td></tr>`).join('')}</tbody></table>` : '<span class="mute">No runs yet.</span>';
  },
  auto() {
    if (!$('#resAuto').checked) return;
    for (const sym of S.selected) { const x = Store.d[sym]; if (!x || x.P.length < 20000) continue; const lt = (this.lastTicks || {})[sym] || 0; if (x.P.length - lt >= 20000) { $('#resSym').value = sym; this.run(true); break; } }
  },
  exportJson() {
    const blob = { research: this.last, predictions: this.lastPred, history: this.hist };
    if (!this.last && !this.lastPred) { toast('Run research first.'); return; }
    const text = JSON.stringify(blob, null, 1);
    try { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = `research-${(this.last || this.lastPred).sym}.json`; document.body.appendChild(a); a.click(); setTimeout(() => a.remove(), 2000); toast('Exported research JSON'); }
    catch { navigator.clipboard && navigator.clipboard.writeText(text).then(() => toast('Copied JSON')); }
  }
};
setInterval(() => Res.auto(), 60000);

// Daily grade (Sanchy's rule): good profit per day while the worst day loses under 10% of the account.
function dailyGrade(e) {
  if (!e || !e.n || !e.days) return null;
  const share = e.posDays / e.days, worst = -Math.min(0, e.worstDayPct), avg = e.avgDayPct;
  let g, why;
  if (avg <= 0 || share < 0.5) { g = 'C'; why = avg <= 0 ? 'loses money on an average day' : 'loses on most days'; }
  else if (worst < 10 && share >= 0.6) { g = 'A'; why = `+${fmt(avg, 1)}% average day, worst day −${fmt(worst, 1)}%`; }
  else if (worst < 20) { g = 'B'; why = worst >= 10 ? `worst day −${fmt(worst, 1)}% is over 10%` : 'profitable on too few days'; }
  else { g = 'C'; why = `worst day −${fmt(worst, 1)}%`; }
  return { g, why, html: `<span class="chip g-${g === 'A' ? 'Strong' : g === 'B' ? 'Moderate' : 'Weak'}">Daily ${g}</span> <span class="mute">${why}${e.n < 40 ? ` · only ${e.n} trades, too few to trust yet` : ''}</span>` };
}

// Luck check: how often would RANDOM entries with the same target and stop do this well?
// With no edge, price hits the target before the stop with chance stop/(target+stop).
function luckCheck(st) {
  const tr = (st && st.examTrades) || []; if (tr.length < 5) return null;
  const n = tr.length, k = tr.filter(t => t.R > 0).length;
  const p0 = tr.reduce((s, t) => { const sl = Math.abs(t.entry - t.stop), tp = Math.abs(t.tp - t.entry); return s + sl / Math.max(1e-9, sl + tp); }, 0) / n;
  const lg = x => { let s = 0; for (let i = 2; i <= x; i++) s += Math.log(i); return s; };
  let tail = 0; for (let j = k; j <= n; j++) tail += Math.exp(lg(n) - lg(j) - lg(n - j) + j * Math.log(Math.max(1e-12, p0)) + (n - j) * Math.log(Math.max(1e-12, 1 - p0)));
  let L = 0, cur = 0; for (const t of tr) { cur = t.R > 0 ? cur + 1 : 0; L = Math.max(L, cur); }
  // chance random entries give a win streak at least L long somewhere in n trades
  let q = new Array(L).fill(0); q[0] = 1; let none = 1;
  if (L > 0) { for (let i = 0; i < n; i++) { const nx = new Array(L).fill(0); for (let s = 0; s < L; s++) { if (!q[s]) continue; nx[0] += q[s] * (1 - p0); if (s + 1 < L) nx[s + 1] += q[s] * p0; } q = nx; } none = q.reduce((a, b) => a + b, 0); }
  const m = Math.max(1, st.tried || 1), anyVar = 1 - Math.pow(1 - Math.min(1, tail), m);
  const verdict = tail < 0.01 ? 'very unlikely to be luck' : tail < 0.05 ? 'probably not luck' : tail < 0.2 ? 'could easily be luck' : 'looks like luck';
  return { n, k, p0, tail, streak: L, streakP: 1 - none, anyVar, verdict };
}
function luckHtml(l, tried) {
  if (!l) return '';
  return `<div class="mute" style="white-space:normal"><b>Luck check:</b> with this target and stop, a random entry wins ${pct(l.p0)} of the time. Random entries would win ${l.k}/${l.n} or better ${fmt(l.tail * 100, l.tail < 0.01 ? 2 : 1)}% of the time — <b>${l.verdict}</b>. A ${l.streak}-win streak happens by luck ${fmt(l.streakP * 100, 0)}% of the time. These are exam trades on data the strategy never trained on, so the many versions it tried while evolving don't inflate this.</div>`;
}

// ---------------- Auto-Lab: see every exam trade ----------------
const ALT = {
  key: null, chart: null,
  open(key, start) {
    const st = AL.st[key]; if (!st || !st.examTrades) return; this.key = key;
    const tr = st.examTrades, nm = esc(App.info(st.sym).name), fn = esc(Evolve.FAMILY_NAMES[st.fam]), tfn = { 0: 'ticks', 300: 'M5', 900: 'M15', 1800: 'M30' }[st.examTf || 0];
    const days = {}; for (const t of tr) { const d = new Date(t.t0 * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }); (days[d] ||= []).push(t); }
    const rp = riskOpt().riskPct, side = t => t.dir > 0 ? 'BUY' : 'SELL';
    const dayRows = Object.entries(days).map(([d, a]) => { const r = a.reduce((s, t) => s + t.R, 0); return `<tr><td>${esc(d)}</td><td>${a.length}</td><td>${a.filter(t => t.R > 0).length}</td><td class="${r >= 0 ? 'up' : 'dn'}">${r >= 0 ? '+' : ''}${fmt(r * rp, 1)}%</td></tr>`; }).join('');
    const rows = tr.map((t, i) => `<tr data-alt="${i}" style="cursor:pointer"><td>${ts(t.t0)}</td><td><b class="${t.dir > 0 ? 'up' : 'dn'}">${side(t)}</b></td><td>${esc(t.type || '')}${t.grade ? ' ' + esc(t.grade) : ''}</td><td>${fmt(t.entry, 2)}</td><td>${fmt(t.stop, 2)} / ${fmt(t.tp, 2)}</td><td>${fmt(t.exit, 2)} (${esc(t.why || '')})</td><td class="${t.R > 0 ? 'up' : 'dn'}">${t.R > 0 ? '+' : ''}${fmt(t.R * rp, 2)}%</td></tr>`).reverse().join('');
    $('#alTrades').innerHTML = `<div class="card"><div class="row" style="justify-content:space-between;align-items:center"><h3 style="margin:0">${fn} on ${nm} — its exam trades</h3><button class="sm" id="altClose">Close</button></div>
      <p class="mute">These are the trades behind the exam result, on data it never saw while evolving: only the ones that passed its condition filter and learned rules. Every trade is a <b>${tr[0] && tr[0].dir > 0 ? 'BUY' : 'SELL'}</b> (${st.sym.startsWith('BOOM') ? 'Boom: sell the drift down' : st.sym.startsWith('CRASH') ? 'Crash: buy the drift up' : 'with the trend'}). % is at your ${rp}% risk. <b>Tap a trade to see it on the chart.</b></p>
      <div id="altChart" style="height:280px;margin:8px 0"></div><div id="altInfo" class="mute"></div>
      <p>${dailyGrade(st.exam) ? dailyGrade(st.exam).html : ''}</p>${luckHtml(luckCheck(st), st.tried)}<h3>Day by day</h3><table class="stack"><thead><tr><th>Day</th><th>Trades</th><th>Won</th><th>Result</th></tr></thead><tbody>${dayRows}</tbody></table>
      <h3>Every trade (newest first)</h3><table class="stack"><thead><tr><th>Opened</th><th>Side</th><th>Setup</th><th>Entry</th><th>Stop / target</th><th>Exit</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    $('#altClose').onclick = () => { $('#alTrades').innerHTML = ''; if (this.chart) { this.chart.remove(); this.chart = null; } };
    $('#alTrades').querySelectorAll('[data-alt]').forEach(r => r.onclick = () => this.show(+r.dataset.alt));
    $('#alTrades').scrollIntoView({ behavior: 'smooth' });
    return this.show(start ?? tr.length - 1);
  },
  async show(i) {
    const st = AL.st[this.key], t = st.examTrades[i]; if (!t) return; const seq = this.seq = (this.seq || 0) + 1;
    if (this.chart) this.chart.remove();
    this.chart = LightweightCharts.createChart($('#altChart'), { autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#9fb0bf' }, grid: { vertLines: { color: '#17212b' }, horzLines: { color: '#17212b' } }, timeScale: { timeVisible: true, secondsVisible: !st.examTf, borderColor: '#24313e' }, rightPriceScale: { borderColor: '#24313e' } });
    let s;
    try {
      if (st.examTf) {
        const c = await Lv.candles(st.sym, st.examTf, 3, 600); if (seq !== this.seq) return; const k = c.findIndex(x => x.time >= t.t0);
        if (k < 0) throw new Error('That trade is older than the candles Deriv returns now.');
        const e = c.findIndex(x => x.time >= t.t1), part = c.slice(Math.max(0, k - 60), Math.min(c.length, (e < 0 ? k : e) + 15));
        s = this.chart.addCandlestickSeries({ upColor: '#2ecc71', downColor: '#ff5c5c', wickUpColor: '#2ecc71', wickDownColor: '#ff5c5c', borderVisible: false }); s.setData(part);
        if (st.fam === 'levels' || st.fam === 'pattern') { const lv = Core.horizontalLevels(c.slice(0, k), Lv.opt()); for (const L of (lv.levels || lv || []).slice(0, 6)) s.createPriceLine({ price: L.price, color: '#5aa9ff55', lineWidth: 1, lineStyle: 2, title: 'level' }); }
      } else {
        const D0 = AL.tickData(st.sym); if (!D0) throw new Error('The ticks for this trade are not stored on this phone any more.');
        let k = D0.T.findIndex(x => x >= t.t0); if (k < 0) throw new Error('Ticks not found.');
        const e = Math.max(k, D0.T.findIndex(x => x >= t.t1)), pts = []; let last = 0;
        for (let j = Math.max(0, k - 300); j < Math.min(D0.T.length, e + 100); j++) if (D0.T[j] > last) { pts.push({ time: D0.T[j], value: D0.P[j] }); last = D0.T[j]; }
        s = this.chart.addLineSeries({ color: '#9fb0bf', lineWidth: 1 }); s.setData(pts);
      }
      const win = t.R > 0;
      s.createPriceLine({ price: t.entry, color: '#e0e6ec', lineWidth: 1, title: 'entry' });
      s.createPriceLine({ price: t.stop, color: '#ff5c5c', lineWidth: 1, lineStyle: 2, title: 'stop' });
      s.createPriceLine({ price: t.tp, color: '#2ecc71', lineWidth: 1, lineStyle: 2, title: 'target' });
      const snap = x => { if (!st.examTf) return x; return Math.floor(x / st.examTf) * st.examTf; };
      s.setMarkers([{ time: snap(t.t0), position: t.dir > 0 ? 'belowBar' : 'aboveBar', color: t.dir > 0 ? '#2ecc71' : '#ff5c5c', shape: t.dir > 0 ? 'arrowUp' : 'arrowDown', text: t.dir > 0 ? 'BUY' : 'SELL' }, { time: snap(t.t1), position: 'inBar', color: win ? '#2ecc71' : '#ff5c5c', shape: 'circle', text: win ? 'won' : 'lost' }].sort((x, y) => x.time - y.time));
      this.chart.timeScale().fitContent();
      $('#altInfo').innerHTML = `<b>${t.dir > 0 ? 'BUY' : 'SELL'}</b> ${ts(t.t0)} · ${esc(t.type || '')}${t.grade ? ' ' + esc(t.grade) : ''} · entry ${fmt(t.entry, 2)}, stop ${fmt(t.stop, 2)}, target ${fmt(t.tp, 2)} → closed ${fmt(t.exit, 2)} at ${esc(t.why || '')}, <span class="${win ? 'up' : 'dn'}">${win ? '+' : ''}${fmt(t.R * riskOpt().riskPct, 2)}%</span>. Dashed blue lines are the levels it saw before entering.`;
    } catch (err) { $('#altInfo').innerHTML = `<span class="warn">${esc(err.message)}</span>`; }
  }
};

// ---------------- next entries: where the working strategies would fire next ----------------
const NX = {
  html: '', at: 0,
  // strategies worth following: LIVE, TRIAL, or a positive exam that the luck check says is probably real
  picks() {
    return Object.values(AL.st).filter(s => ['levels'].includes(s.fam) && s.examParams && s.exam && s.exam.n && (s.armed || s.trial || s.follow || (s.exam.meanR > 0 && (luckCheck(s) || {}).tail < 0.05)) && !((s.benchedUntil || 0) > Date.now()));
  },
  perDay(s) { const tr = s.examTrades || []; if (tr.length < 2) return NaN; const span = (tr[tr.length - 1].t0 - tr[0].t0) / 86400; return span > 0.5 ? tr.length / span : NaN; },
  async zones(s) {
    const p = s.examParams, c = (await Lv.candles(s.sym, p.tf, 1, 60)).slice(0, -1); if (c.length < 200) return null;
    const d = App.info(s.sym).kind === 'boom' ? -1 : 1, last = c[c.length - 1], px = last.close, a = Core.typicalAtr(c, c.length), n = c.length;
    const setups = ['dip', 'breakout', 'trendline'].filter((_, i) => p.setups & (1 << i));
    const lv = Core.horizontalLevels(c, Lv.opt()), tl = setups.includes('trendline') ? Core.trendLines(c, Object.assign({}, Lv.opt(), { lookback: 150 })) : [];
    // typical drift per candle without spikes, to guess how soon price reaches a zone above/below
    const mv = []; for (let i = n - 60; i < n; i++) if (i > 0) mv.push(c[i].close - c[i - 1].close); mv.sort((x, y) => x - y); const drift = mv[Math.floor(mv.length / 2)] || 0;
    const z = [], beyond = price => lv.filter(L => (L.price - price) * d > L.tol).sort((x, y) => (x.price - y.price) * d)[0];
    const eta = dist => { const v = drift * d; if (dist <= 0) return 'now'; if (v <= 0) return 'needs a pullback'; const k = dist / v; return k > 200 ? 'not soon' : `~${Math.max(1, Math.round(k))} candle${Math.round(k) > 1 ? 's' : ''}`; };
    for (const L of lv) {
      const t = beyond(L.price), tp = t ? t.price - d * t.tol : L.price + d * 2 * a;
      if (setups.includes('dip') && (px - L.price) * d > 0) { // level on the "buy the dip" side
        const dist = (px - (L.price + d * L.tol)) * d;
        z.push({ kind: 'Dip at level', zone: [L.price, L.price + d * L.tol], trigger: `a ${p.tf / 60}-min candle dips into ${fmt(L.price, 2)}–${fmt(L.price + d * L.tol, 2)} and closes back ${d > 0 ? 'above' : 'below'} it`, stop: L.price - d * (L.tol + 0.5 * a), tp, dist, when: dist <= 0 ? 'now' : (d > 0 ? 'on a pullback (or a spike) down' : 'on a pullback (or a spike) up'), touches: L.touches });
      }
      if (setups.includes('breakout') && (L.price - px) * d > 0) {
        const dist = (L.price - px) * d;
        z.push({ kind: 'Breakout close', zone: [L.price, L.price], trigger: `a ${d > 0 ? 'green' : 'red'} ${p.tf / 60}-min candle closes ${d > 0 ? 'above' : 'below'} ${fmt(L.price, 2)}`, stop: L.price - d * (L.tol + 0.5 * a), tp, dist, when: eta(dist), touches: L.touches });
      }
    }
    for (const T of tl) {
      if (T.type !== (d > 0 ? 'R' : 'S')) continue;
      const v = T.at(n), dist = (v - px) * d; if (dist < -T.tol) continue;
      const t = beyond(v), tp = t ? t.price - d * t.tol : v + d * 2 * a;
      z.push({ kind: 'Trendline break', zone: [v, v + d * T.tol], trigger: `a ${p.tf / 60}-min candle closes ${d > 0 ? 'above' : 'below'} ${fmt(v + d * T.tol, 2)} (the ${T.slope} line, moving ${fmt(Math.abs(T.m), 2)} pts per candle)`, stop: v - d * (T.tol + 0.5 * a), tp, dist: dist + T.tol, when: eta(dist + T.tol), touches: T.touches });
    }
    z.sort((x, y) => Math.abs(x.dist) - Math.abs(y.dist));
    // reasons NOT to enter right now (each one is something that lost money for this strategy)
    const no = [];
    if (dayLocked()) no.push('You hit your daily limit on the Risk tab. Stop for today.');
    if ((s.benchedUntil || 0) > Date.now()) no.push('Benched: its last live trades lost money.');
    try {
      const F = Evolve.candleFeatures(c), thr = ((AL.cdata[s.sym] || {}).thr || {})[p.tf];
      if (s.allowed && thr) { const rg = Evolve.regimeAt(F, n - 1, thr); if (!s.allowed.includes(rg)) no.push(`Market is ${Evolve.regimeName(rg, true)} right now. In training this strategy lost money in that condition; it only trades in ${s.allowed.map(x => Evolve.regimeName(x, true)).join(', ')}.`); }
      if (s.rules) { const f = Evolve.candleFeat(c, F, n - 1); for (const rule of s.rules) if (!Evolve.passRules([rule], f)) no.push(`Its learned rule says ${Evolve.describeRule(rule, true)}, and that's true right now. Its losing trades came from setups like this.`); }
      const recent = c.slice(-12), big = recent.filter(k => (k.close - k.open) * -d > 3 * a).length;
      if (big) no.push(`${big} spike candle${big > 1 ? 's' : ''} in the last 12 candles: levels near price were just broken, so the zones above may be stale until new ones form.`);
    } catch (e) {}
    if (z[0] && Math.abs(z[0].tp - (z[0].zone[0])) < 2 * (+S.alCost || 0)) no.push('The nearest target is less than twice the spread away, so even a win would barely pay.');
    const lastLoss = (s.examTrades || []).map((t, i) => ({ t, i })).filter(x => x.t.R < 0).pop();
    return { s, d, px, a, no, lastLoss, z: z.slice(0, 3), tfn: { 300: 'M5', 900: 'M15', 1800: 'M30' }[p.tf], perDay: this.perDay(s) };
  },
  wire(el) {
    el.querySelectorAll('[data-nxloss]').forEach(b => b.onclick = async () => {
      const v = b.dataset.nxloss, cut = v.lastIndexOf('|'), key = v.slice(0, cut), i = v.slice(cut + 1);
      if (UI.tab !== 'auto') UI.show('auto');
      await ALT.open(key, +i);
      const t = AL.st[key].examTrades[+i];
      $('#altInfo').insertAdjacentHTML('afterbegin', `<div class="stop" style="margin-bottom:6px">This is a real losing trade from this strategy (${esc(t.why || 'stop')}, ${fmt(t.R, 2)}R). Compare it with the chart now before you enter.</div>`);
    });
  },
  async refresh() {
    const picks = this.picks(); let out = [];
    for (const s of picks) { try { const r = await this.zones(s); if (r) out.push(r); } catch (e) {} }
    const total = out.reduce((t, r) => t + (isFinite(r.perDay) ? r.perDay : 0), 0);
    const block = r => {
      const s = r.s, nm = esc(App.info(s.sym).name), side = r.d > 0 ? 'BUY' : 'SELL', tag = s.armed ? 'LIVE' : s.trial ? 'TRIAL' : s.follow ? 'FOLLOWING' : 'WATCH';
      const rows = r.z.length ? r.z.map(z => `<tr><td><b class="${r.d > 0 ? 'up' : 'dn'}">${side}</b> ${esc(z.kind)}</td><td>${esc(z.trigger)}</td><td>stop ${fmt(z.stop, 2)} · target ${fmt(z.tp, 2)}</td><td>${fmt(z.dist, 2)} pts away · ${esc(z.when)}</td></tr>`).join('') : '<tr><td colspan="4" class="mute">No zone close enough right now.</td></tr>';
      const key = esc(s.key || s.sym + '|' + s.fam), stop = r.no.length ? `<div class="stop" style="margin:6px 0"><b>DO NOT ENTER right now.</b><ul style="margin:4px 0 0 18px;padding:0">${r.no.map(x => `<li>${esc(x)}</li>`).join('')}</ul>${r.lastLoss ? `<button class="sm" data-nxloss="${key}|${r.lastLoss.i}">Show a losing trade from this strategy</button>` : ''}</div>` : `<div class="go" style="margin:6px 0">OK to take its next alert — nothing says skip right now.</div>`;
      return `<div style="margin-top:10px"><b>${nm}${s.name ? ' · ' + esc(s.name) : ''} · ${r.tfn} · ${tag}</b>${stop} <span class="mute">price ${fmt(r.px, 2)} · about ${isFinite(r.perDay) ? fmt(r.perDay, 1) : '?'} trades a day in its exam</span><table class="stack"><thead><tr><th>Setup</th><th>Fires when</th><th>Plan</th><th>How close</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    };
    this.html = out.length ? `<div class="card"><h3 style="margin-top:0">Next entries</h3><p class="mute">Where the strategies that are working would fire next, nearest first. It's only a real entry if it also grades high enough and passes its learned skip rules — you'll get the alert then. "WATCH" = good but not proven: demo only. Together these average about <b>${fmt(total, 0)} trades a day</b>.</p>${out.map(block).join('')}</div>`
      : `<div class="card"><h3 style="margin-top:0">Next entries</h3><p class="mute">No strategy is working well enough to follow yet. Leave Auto-Lab running.</p></div>`;
    this.at = Date.now();
    for (const id of ['#alNext', '#tdNext']) if ($(id)) { $(id).innerHTML = this.html; this.wire($(id)); }
  }
};

// ---------------- export for review ----------------
const EXP = {
  how(s, side) {
    const p = s.examParams || {}, up = side === 'BUY', tfm = (p.tf || 300) / 60, o = Lv.opt(), L = ['How it finds the setup (exact rules):'];
    L.push(`  Levels: horizontal wick-to-wick levels on ${tfm}-min candles that price touched at least ${o.minTouches} times (tolerance ${o.tol} ATR). Rebuilt as new candles form.`);
    if (p.setups & 1) L.push(`  DIP: a candle's ${up ? 'low dips into' : 'high pokes into'} a level (within its tolerance), and both that candle and the one before close ${up ? 'above' : 'below'} the level.`);
    if (p.setups & 2) L.push(`  BREAKOUT: the previous candle closed ${up ? 'below' : 'above'} a level and this ${up ? 'green' : 'red'} candle closes ${up ? 'above' : 'below'} it.`);
    if (p.setups & 4) L.push(`  TRENDLINE BREAK: a ${up ? 'falling (resistance)' : 'rising (support)'} trendline drawn through swing ${up ? 'highs' : 'lows'}; the previous candle closed on the wrong side and this candle closes ${up ? 'above' : 'below'} the line by more than its tolerance.`);
    L.push(`  Grade: the level/line is graded by how many times it held (A+ best); only grade ${p.minGrade} or better is taken.`);
    L.push(`  Entry: ${side} at the open of the next candle. Stop: just ${up ? 'below' : 'above'} the level (its tolerance + half an ATR). Target: the next level ${up ? 'above' : 'below'} (or 2 ATR if none). Close at market after ${Math.round(p.maxHold)} candles if neither is hit.`);
    if (s.rules && s.ruleNotes) L.push(`  Skip when: ${s.ruleNotes.join('; ')}`);
    return L;
  },
  alertsConfig() {
    const out = Object.values(AL.st).filter(s => (s.follow || s.armed || s.trial) && ['levels', 'pattern'].includes(s.fam) && s.examParams).map(s => ({ sym: s.sym, name: s.name || `${App.info(s.sym).name} ${Evolve.FAMILY_NAMES[s.fam]}`, fam: s.fam, dir: App.info(s.sym).kind === 'boom' ? -1 : 1, params: s.examParams }));
    return JSON.stringify({ v: 1, lv: Lv.opt(), risk: riskOpt(), strategies: out });
  },
  async copyAlerts() {
    const txt = this.alertsConfig();
    try { await navigator.clipboard.writeText(txt); toast('Copied. Paste it into the STRATEGIES variable on your alerts server.'); } catch (e) { prompt('Copy this:', txt); }
  },
  text() {
    const rp = riskOpt().riskPct, L = [], tfn = x => ({ 0: 'ticks', 300: 'M5', 900: 'M15', 1800: 'M30' }[x || 0] || x);
    L.push('CRASH & BOOM LAB — AUTO-LAB EXPORT', `Exported ${new Date().toString()}`, `Risk per trade ${rp}% · spread ${S.alCost || 0} pts · balance $${riskOpt().balance}`, '');
    const rows = Object.values(AL.st).filter(s => s.exam && s.exam.n).sort((a, b) => (b.exam.meanR || -9) - (a.exam.meanR || -9));
    for (const s of rows) {
      const e = s.exam, p = s.examParams || {}, dg = dailyGrade(e), lk = luckCheck(s), side = App.info(s.sym).kind === 'boom' ? 'SELL' : 'BUY';
      L.push(`=== ${App.info(s.sym).name} · ${s.name || Evolve.FAMILY_NAMES[s.fam]} · ${s.armed ? 'LIVE' : s.trial ? 'TRIAL' : s.follow ? 'FOLLOWING (saved)' : 'off'} ===`);
      if (s.fam === 'levels') L.push(`Setup: ${side} on ${tfn(p.tf)} at ${['dip', 'breakout', 'trendline'].filter((_, i) => p.setups & (1 << i)).join(' + ')} setups, grade ${p.minGrade} or better, close within ${Math.round(p.maxHold)} candles.`), L.push(...EXP.how(s, side));
      else if (s.fam === 'pattern') L.push(`Setup: ${side} on ${tfn(p.tf)} after a ${p.pattern} candle${p.atLevel ? ' at a level' : ''}, stop ${fmt(p.slAtr, 2)} ATR, target ${fmt(p.rr, 2)}× the stop, close within ${Math.round(p.maxHold)} candles.`);
      else L.push(`Setup (tick strategy): ${JSON.stringify(p)}`);
      if (s.allowed) L.push(`Only trades in: ${s.allowed.map(r => Evolve.regimeName(r, s.candle)).join(', ')}`);
      if (s.ruleNotes) L.push(`Learned from losses: ${s.ruleNotes.join('; ')}`);
      if (s.best) L.push(`Training: ${s.best.n} trades, ${pct(s.best.win)} won, ${fmt(s.best.meanR, 3)}R/trade`);
      L.push(`Exam (unseen data): ${e.n} trades, ${pct(e.winRate)} won, ${fmt(e.meanR, 3)}R/trade (range ${fmt(e.ciR[0], 3)} to ${fmt(e.ciR[1], 3)}), PF ${fmt(e.pf, 2)}, longest losing streak ${e.maxLosses}`);
      L.push(`Days: profitable ${e.posDays}/${e.days}, average ${fmt(e.avgDayPct, 1)}%/day, worst day ${fmt(e.worstDayPct, 1)}% at ${rp}% risk`);
      L.push(`Grade: ${e.grade} · Daily ${dg ? dg.g + ' (' + dg.why + ')' : '–'} · variants tried ${s.tried || 0}`);
      if (lk) L.push(`Luck check: random entries win ${pct(lk.p0)}; this record by luck ${fmt(lk.tail * 100, 2)}% (${lk.verdict}); ${lk.streak}-win streak by luck ${fmt(lk.streakP * 100, 0)}%`);
      const live = AL.entries.filter(x => x.sym === s.sym && x.fam === s.fam && x.R != null);
      if (live.length) L.push(`Live alerts so far: ${live.length} closed, ${live.filter(x => x.R > 0).length} won, total ${fmt(live.reduce((a, x) => a + x.R, 0), 2)}R`);
      if (s.examTrades) { L.push('Exam trades (opened UTC | side | setup | entry | stop | target | exit | why | R):'); for (const t of s.examTrades.slice(-40)) L.push([new Date(t.t0 * 1000).toISOString().slice(0, 16).replace('T', ' '), t.dir > 0 ? 'BUY' : 'SELL', (t.type || '') + (t.grade ? ' ' + t.grade : ''), fmt(t.entry, 2), fmt(t.stop, 2), fmt(t.tp, 2), fmt(t.exit, 2), t.why, fmt(t.R, 2)].join(' | ')); }
      L.push('');
    }
    if (!rows.length) L.push('No strategy has finished an exam yet. Leave Auto-Lab running a few minutes.');
    return L.join('\n');
  },
  async go() {
    const txt = this.text(), name = `auto-lab-${new Date().toISOString().slice(0, 10)}.txt`;
    try { const f = new File([txt], name, { type: 'text/plain' }); if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: 'Auto-Lab export' }); return; } } catch (e) { if (e && e.name === 'AbortError') return; }
    try { await navigator.clipboard.writeText(txt); toast('Copied — paste it into your chat with Claude.'); } catch (e) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' })); a.download = name; a.click(); }
  }
};

// ---------------- results by time of day ----------------
function timeOfDay(trades, usdOf = t => t.usd) {
  if (!trades.length) return '';
  const B = [[0, 4], [4, 8], [8, 12], [12, 16], [16, 20], [20, 24]], lab = h => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' });
  const by = B.map(() => ({ n: 0, w: 0, usd: 0 })); let W = 0;
  for (const t of trades) { const h = new Date(t.t0 * 1000).getHours(), b = by[Math.floor(h / 4)], u = usdOf(t); b.n++; b.usd += u; if (u > 0) { b.w++; W++; } }
  const N = trades.length, p = W / N; let chi = 0, df = -1;
  for (const b of by) if (b.n) { df++; const ew = b.n * p, el = b.n * (1 - p); if (ew > 0) chi += (b.w - ew) ** 2 / ew; if (el > 0) chi += (b.n - b.w - el) ** 2 / el; }
  const pv = df > 0 ? Core.chiSqP(chi, df) : NaN, small = N < 60;
  const best = by.map((b, i) => ({ b, i })).filter(x => x.b.n).sort((x, y) => y.b.usd - x.b.usd)[0];
  const verdict = small ? `Only ${N} trades — far too few to tell whether time of day matters. You need about 60+ (10+ in each block).`
    : pv < 0.01 ? `Win rate really does differ by time of day (chance of this being luck: ${fmt(pv * 100, 1)}%). Best block: ${lab(B[best.i][0])}–${lab(B[best.i][1] % 24)}. Check it holds on fresh data before relying on it.`
    : `No real time-of-day effect: the differences look like luck (chance of luck: ${fmt(pv * 100, 0)}%). Trading at any hour gives about the same odds.`;
  return `<h3>By time of day (your phone's time)</h3><div class="${!small && pv < 0.01 ? 'go' : 'mute'}" style="margin-bottom:6px">${verdict}</div><table class="stack"><thead><tr><th>Hours</th><th>Trades</th><th>Won</th><th>Profit</th></tr></thead><tbody>${by.map((b, i) => `<tr><td>${lab(B[i][0])}–${lab(B[i][1] % 24)}</td><td>${b.n}${b.n && b.n < 10 ? ' <span class="mute">(small)</span>' : ''}</td><td>${b.n ? pct(b.w / b.n) : '–'}</td><td class="${b.usd >= 0 ? 'up' : 'dn'}">${b.n ? '$' + fmt(b.usd, 2) : '–'}</td></tr>`).join('')}</tbody></table>`;
}

// ---------------- compounding test ----------------
const CP = {
  user(sym) {
    const r = riskOpt(), cost = +$('#bCost').value || +S.alCost || 0;
    return { gainPct: +$('#cpGain').value || 18, minPct: +$('#cpMin').value || 0, tpPts: +$('#cpTp').value || 5, slPts: +$('#cpSl').value || 10, N: Math.max(1, +$('#cpN').value || 20), start: +$('#cpBal').value || 100,
      pv: r.pv, minLot: r.minLot, lotStep: r.lotStep, maxLot: +$('#cpMax').value || 0, cost, dir: dirFor(sym, $('#lsDir').value), lv: Lv.opt() };
  },
  baseParams() {
    const src = $('#cpSrc').value, tf = +$('#cpTf').value;
    if (src === 'levels') { const m = [['lsDip', 1], ['lsBrk', 2], ['lsTl', 4]].reduce((s, [id, b]) => s + ($('#' + id).checked ? b : 0), 0) || 1; return { tf, setups: m, minGrade: $('#lsG').value, maxHold: +$('#lsHold').value || 48, slMul: 1 }; }
    return { tf, pattern: $('#cpPat').value, momentum: 3, atLevel: 0, maxHold: 24, slMul: 1 };
  },
  async candles(sym, tf) { return (await Lv.candles(sym, tf, 3, 600)).slice(0, -1); },
  explain(u) {
    const L = u.gainPct * (u.slPts + u.cost) / Math.max(1e-9, u.tpPts - u.cost), need = (u.minPct + L) / (u.gainPct + L);
    return { lossPct: L, needWin: need };
  },
  render(sym, u, title, run, base, extra) {
    const st = Evolve.compoundStats(run.pct, u.start, u.N), ex = this.explain(u), nm = esc(App.info(sym).name);
    const ok = st.n >= u.N && st.perTrade * 100 >= u.minPct;
    const rows = run.trades.slice(0, u.N).map((t, i) => `<tr><td>${i + 1}</td><td>${ts(t.t0)}</td><td>${t.lot}</td><td class="${t.usd > 0 ? 'up' : 'dn'}">${t.usd > 0 ? 'win' : 'loss'} (${esc(t.why)})</td><td class="${t.usd > 0 ? 'up' : 'dn'}">${(t.usd / t.balBefore * 100).toFixed(1)}%</td><td>$${fmt(t.balAfter, 2)}</td></tr>`).join('');
    let b = u.start; const path = [u.start].concat(run.pct.slice(0, u.N).map(x => (b = Math.max(0, b * (1 + x)))));
    return `<div class="${ok ? 'go' : 'stop'}">${esc(title)} · ${nm}: ${st.n < u.N ? `only ${st.n} trades happened in the test period (you asked for ${u.N}). ` : ''}$${fmt(u.start, 2)} → $${fmt(st.end, 2)} over ${st.n} trades, ${st.wins} won. Average per trade: <b>${fmt(st.perTrade * 100, 1)}%</b> vs your minimum ${u.minPct}% — <b>${ok ? 'ACCEPTED' : 'NOT accepted'}</b>.</div>
    <div class="card"><div class="grid">${[['Each win', `+${u.gainPct}%`], ['Each full stop-out', `about −${fmt(ex.lossPct, 1)}%`], ['Win rate needed for your minimum', pct(ex.needWin)], ['Lowest balance on the way', `$${fmt(st.low, 2)}`], ['Odds of blowing the account in ' + u.N + ' trades', pct(st.mcBlown)], ['Odds of ending in profit', pct(st.mcProfit)]].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:17px">${v}</div></div>`).join('')}</div>
    <p class="mute">The odds come from reshuffling this strategy's real trade results 4,000 times. Spread ${u.cost} pts counted. A spike through the stop fills at the candle's worst price, so some losses are bigger than a normal stop-out.${run.skipped ? ` ${run.skipped} setups skipped because the lot was below the minimum.` : ''}</p>
    ${extra || ''}
    ${timeOfDay(run.trades.slice(0, u.N))}
    <h3>Balance ($)</h3>${svgLine(path, '#5aa9ff')}
    <table class="stack"><thead><tr><th>#</th><th>Opened</th><th>Lots</th><th>Result</th><th>Change</th><th>Balance</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  },
  async run() {
    const sym = $('#bSym').value, u = this.user(sym), p = this.baseParams(), btn = $('#cpRun'); btn.disabled = true; btn.textContent = 'Loading…';
    try {
      const c = await this.candles(sym, p.tf); if (c.length < 400) throw new Error('Deriv returned too few candles.');
      const split = Math.floor(c.length * 0.7), run = Evolve.compoundRun(Core, c, $('#cpSrc').value, p, u, { from: split }, null, u.start);
      $('#cpOut').innerHTML = this.render(sym, u, 'Your settings, newest 30% of the data', run);
    } catch (e) { $('#cpOut').innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
    btn.disabled = false; btn.textContent = 'Run compounding test';
  },
  async evolve() {
    const sym = $('#bSym').value, u = this.user(sym), src = $('#cpSrc').value, fam = src === 'levels' ? 'compLevels' : 'compPattern', btn = $('#cpEvo');
    btn.disabled = true; btn.textContent = 'Evolving…';
    try {
      const byTf = {}; for (const tf of [300, 900, 1800]) byTf[tf] = await this.candles(sym, tf);
      const F = {}, thr = {}; for (const tf in byTf) { F[tf] = Evolve.candleFeatures(byTf[tf]); thr[tf] = Evolve.thresholds(F[tf], 120, Math.floor(byTf[tf].length * 0.7)); }
      const split = tf => Math.floor(byTf[tf].length * 0.7);
      const trainLogs = p => byTf[p.tf].length < 400 ? [] : Evolve.compoundRun(Core, byTf[p.tf], src, p, u, { to: split(p.tf) }, null, 1000).logs;
      const st = { pop: [{ params: this.baseParams() }] };
      for (let g = 0; g < 12; g++) { btn.textContent = `Evolving… round ${g + 1}/12`; await new Promise(r => setTimeout(r, 10)); Evolve.generation(st, fam, trainLogs, { minTrades: 15 }); }
      if (!st.best) throw new Error('No variant produced 15+ trades on the training data. Try a smaller target, a wider stop, or M5.');
      let p = st.best.params;
      // learn skip rules from the losing training trades
      const tr = Evolve.compoundRun(Core, byTf[p.tf], src, p, u, { to: split(p.tf) }, null, 1000);
      const X = tr.trades.map(t => Evolve.candleFeat(byTf[p.tf], F[p.tf], Math.max(1, t.i - 1))), L = X.length >= 30 ? Evolve.learnRules(X, tr.logs, 15) : { rules: [] };
      const skip = L.rules.length ? (j => !Evolve.passRules(L.rules, Evolve.candleFeat(byTf[p.tf], F[p.tf], j))) : null;
      const examNo = Evolve.compoundRun(Core, byTf[p.tf], src, p, u, { from: split(p.tf) }, null, u.start);
      const examRules = skip ? Evolve.compoundRun(Core, byTf[p.tf], src, p, u, { from: split(p.tf) }, skip, u.start) : null;
      const sNo = Evolve.compoundStats(examNo.pct, u.start, u.N), sR = examRules ? Evolve.compoundStats(examRules.pct, u.start, u.N) : null;
      const useRules = sR && sR.n >= Math.min(u.N, 10) && sR.perTrade > sNo.perTrade, run = useRules ? examRules : examNo;
      const base = Evolve.compoundRun(Core, byTf[this.baseParams().tf], src, this.baseParams(), u, { from: split(this.baseParams().tf) }, null, u.start), sB = Evolve.compoundStats(base.pct, u.start, u.N);
      const tfn = { 300: 'M5', 900: 'M15', 1800: 'M30' }[p.tf];
      const desc = src === 'levels' ? `${tfn}, ${['dip', 'breakout', 'trendline'].filter((_, i) => p.setups & (1 << i)).join(' + ')}, grade ${p.minGrade}+, out within ${Math.round(p.maxHold)} candles, stop ${fmt(u.slPts * p.slMul, 2)} pts` : `${tfn}, ${p.pattern}${p.atLevel ? ' at a level' : ''}, out within ${Math.round(p.maxHold)} candles, stop ${fmt(u.slPts * p.slMul, 2)} pts`;
      const extra = `<p><b>What it changed:</b> ${esc(desc)}.${useRules ? ` Learned from losses: ${esc(L.rules.map(r => Evolve.describeRule(r, true)).join('; '))}.` : ''}</p><p class="mute">${st.tried} variants tried on the older 70% only. Your original settings on the same newest 30%: ${fmt(sB.perTrade * 100, 1)}% per trade, $${fmt(u.start, 2)} → $${fmt(sB.end, 2)}. Evolved: ${fmt(Evolve.compoundStats(run.pct, u.start, u.N).perTrade * 100, 1)}% per trade.</p>`;
      const u2 = Object.assign({}, u, { slPts: u.slPts * p.slMul });
      $('#cpOut').innerHTML = this.render(sym, u2, 'Evolved, tested on the newest 30% (never seen while evolving)', run, null, extra);
    } catch (e) { $('#cpOut').innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
    btn.disabled = false; btn.textContent = 'Evolve to fix mistakes';
  }
};

// ---------------- level-strategy backtest + candle replay ----------------
const dirFor = (sym, pick) => pick === 'buy' ? 1 : pick === 'sell' ? -1 : App.info(sym).kind === 'boom' ? -1 : 1;
const riskOpt = () => { const r = load('risk', {}); return { balance: +r.rBal || 1000, riskPct: +r.rPct || 2, pv: +r.rPv || 1, minLot: +r.rMin || 0.2, lotStep: +r.rStep || 0.01 }; };
const LS = {
  opts(sym) {
    const setups = [['lsDip', 'dip'], ['lsBrk', 'breakout'], ['lsTl', 'trendline']].filter(([id]) => $('#' + id).checked).map(x => x[1]);
    return Object.assign(riskOpt(), Lv.opt(), { cost: +$('#bCost').value || +S.alCost || 0, dir: dirFor(sym, $('#lsDir').value), setups, minGrade: $('#lsG').value, maxHold: +$('#lsHold').value || 48 });
  },
  async run() {
    const sym = $('#bSym').value, g = +$('#lsTf').value, btn = $('#lsRun'), o = this.opts(sym);
    if (!o.setups.length) { toast('Pick at least one setup.'); return; }
    btn.disabled = true; btn.textContent = 'Loading candles…';
    try {
      const c = (await Lv.candles(sym, g, 3, 300)).slice(0, -1);
      if (c.length < 400) { $('#lsOut').innerHTML = '<div class="warn">Deriv returned too few candles.</div>'; return; }
      btn.textContent = 'Testing…'; await new Promise(r => setTimeout(r, 30));
      const r = Core.levelStrategyScan(c, o); r.c = c; r.sym = sym; r.g = g; this.last = r;
      this.render(r, o);
    } catch (e) { $('#lsOut').innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
    finally { btn.disabled = false; btn.textContent = 'Backtest my levels'; }
  },
  render(r, o) {
    const tfn = $('#lsTf').selectedOptions[0].textContent, nm = esc(App.info(r.sym).name);
    if (!r.n) { $('#lsOut').innerHTML = `<div class="warn">No trades on ${nm} ${tfn} with these settings${r.skippedTooSmall ? ` — ${r.skippedTooSmall} setups skipped because the balance was too small for the minimum lot at ${o.riskPct}% risk` : ''}.</div>`; return; }
    const grp = key => { const by = {}; for (const t of r.trades) (by[t[key]] ||= []).push(t); return Object.entries(by).map(([k, a]) => `<tr><td>${esc(k)}</td><td>${a.length}${a.length < 20 ? ' <span class="mute">(small)</span>' : ''}</td><td>${pct(a.filter(t => t.usd > 0).length / a.length)}</td><td class="${a.reduce((s, t) => s + t.usd, 0) >= 0 ? 'up' : 'dn'}">$${fmt(a.reduce((s, t) => s + t.usd, 0), 2)}</td></tr>`).join(''); };
    const head = l => `<thead><tr><th>${l}</th><th>Trades</th><th>Won</th><th>Net</th></tr></thead>`;
    $('#lsOut').innerHTML = (r.n < 30 ? `<div class="warn">Only ${r.n} trade${r.n > 1 ? 's' : ''}: far too few to judge. The real win rate could be anywhere from ${pct(r.winRate.lo)} to ${pct(r.winRate.hi)}. Loosen the grade filter or use a shorter timeframe to get 30+ trades.</div>` : '') + `<div class="${r.endBalance > r.startBalance ? 'go' : 'stop'}">${nm} ${tfn}: $${fmt(r.startBalance, 2)} → $${fmt(r.endBalance, 2)}${r.blown ? ' (account blown)' : ''} over ${r.n} trades, ${ts(r.c[150].time)} to ${ts(r.c[r.c.length - 1].time)}.</div>
      <div class="card"><div class="grid">${[['Win rate', `${pct(r.winRate.p)} (${pct(r.winRate.lo)}–${pct(r.winRate.hi)})`], ['Profit factor', fmt(r.pf, 2)], ['Avg win / loss', `$${fmt(r.avgWin, 2)} / $${fmt(r.avgLoss, 2)}`], ['Worst drawdown', pct(r.maxDDPct)], ['Losing streak', r.maxConsecLosses], ['Skipped (lot too small)', r.skippedTooSmall]].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:17px">${v}</div></div>`).join('')}</div>
      <p class="mute">${o.cost ? `Spread ${o.cost} pts subtracted from every trade. ` : '<b>No spread counted</b>: set the cost per trade above for honest results. '}${o.riskPct}% risk per trade, $${o.pv}/point/lot, minimum ${o.minLot} lot, grades ${esc($('#lsG').selectedOptions[0].textContent)}. Spikes through a stop fill at the candle's extreme. This tests the past; it isn't a promise.</p>
      <h3>Balance ($)</h3>${svgLine(r.equity.map(p => p.value), '#5aa9ff')}
      <h3>By setup</h3><table class="stack">${head('Setup')}<tbody>${grp('type')}</tbody></table>
      <h3>By grade</h3><table class="stack">${head('Grade')}<tbody>${grp('grade')}</tbody></table>
      ${timeOfDay(r.trades)}
      <h3>Last 50 trades</h3><table class="stack"><thead><tr><th>Opened</th><th>Setup</th><th>Grade</th><th>Lots</th><th>Entry → exit</th><th>Result</th></tr></thead><tbody>${r.trades.slice(-50).reverse().map(t => `<tr><td>${ts(t.t0)}</td><td>${esc(t.type)}</td><td>${t.grade}</td><td>${t.lot}</td><td>${fmt(t.entry, 2)} → ${fmt(t.exit, 2)} (${esc(t.why)})</td><td class="${t.usd > 0 ? 'up' : 'dn'}">$${fmt(t.usd, 2)}</td></tr>`).join('')}</tbody></table></div>`;
  }
};

const Replay = {
  c: [], k: 0, timer: null, chart: null, series: null, plines: [], tls: [], strat: null, pos: null, log: [], bal: 0,
  ensure() {
    if (this.chart || !window.LightweightCharts) return !!this.chart;
    this.chart = LightweightCharts.createChart($('#rpChart'), { autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#9fb0bf' }, grid: { vertLines: { color: '#17212b' }, horzLines: { color: '#17212b' } }, timeScale: { timeVisible: true, borderColor: '#24313e' }, rightPriceScale: { borderColor: '#24313e' }, crosshair: { mode: 0 } });
    this.series = this.chart.addCandlestickSeries({ upColor: '#2ecc8f', downColor: '#ff5c6c', wickUpColor: '#2ecc8f', wickDownColor: '#ff5c6c', borderVisible: false });
    return true;
  },
  async load(sym, g) {
    this.pause();
    sym = sym || $('#rpSym').value; g = g || +$('#rpTf').value;
    if (!this.ensure()) { $('#rpInfo').textContent = 'Chart library failed to load.'; return; }
    $('#rpInfo').textContent = 'Loading candles…';
    try { this.c = (await Lv.candles(sym, g, 3, 300)).slice(0, -1); } catch (e) { $('#rpInfo').textContent = e.message; return; }
    if (this.c.length < 400) { $('#rpInfo').textContent = 'Too few candles from Deriv for this timeframe.'; return; }
    this.sym = sym; this.g = g; this.kind = App.info(sym).kind || ($('#rpDir').value === 'sell' ? 'boom' : 'crash');
    let k = 200 + Math.floor(Math.random() * (this.c.length - 400));
    if ($('#rpStart').value === 'date' && $('#rpDate').value) { const t = Date.parse($('#rpDate').value + 'T00:00:00Z') / 1000, i = this.c.findIndex(x => x.time >= t); k = Math.max(200, i < 0 ? this.c.length - 1 : i); }
    this.k = k; this.pos = null; this.log = []; this.bal = riskOpt().balance;
    this.k0 = k; this.habitsTicks = null; this.restrat();
    const rp = riskOpt(), a = Core.typicalAtr(this.c, k + 1), L = Risk.lot(rp.balance, rp.riskPct, Math.max(a * 2, 1), rp.pv, rp.minLot, rp.lotStep);
    $('#rpLot').value = L.ok ? L.lot : rp.minLot;
    this.draw(true); this.chart.timeScale().fitContent(); this.chart.timeScale().scrollToRealTime();
  },
  restrat() {
    if (!this.c.length) return;
    const setups = [['rpDip', 'dip'], ['rpBrk', 'breakout'], ['rpTlb', 'trendline']].filter(([id]) => $('#' + id).checked).map(x => x[1]);
    this.strat = setups.length ? Core.levelStrategyScan(this.c, Object.assign(riskOpt(), Lv.opt(), { cost: +S.alCost || 0, dir: this.kind === 'boom' ? -1 : 1, minGrade: $('#rpG').value, setups, from: this.k0 })) : { trades: [] };
    this.seenOpen = new Set(this.strat.trades.filter(t => t.i <= this.k).map(t => t.i)); this.reported = false;
  },
  habits() {
    const el = $('#rpHabits'); if (!el || !this.c.length) return;
    const x = Store.d[this.sym], k = this.k;
    // spike habits need ticks: from the ticks stored on this phone (live data, not the replay date)
    if (!this.habitsTicks && x && x.P.length > 20000 && App.info(this.sym).kind) {
      const P = x.P.slice(-150000), st = Core.spikeStudy(P, null, this.kind), dr = Core.driftOdds(P, this.kind, 1);
      this.habitsTicks = st.insufficient ? null : { st, dr, n: P.length };
    }
    const h = this.habitsTicks, aNow = Core.typicalAtr(this.c.slice(Math.max(0, k - 20), k + 1)), aNorm = Core.typicalAtr(this.c, k + 1);
    const ratio = aNow / aNorm, vol = ratio > 1.4 ? 'wilder than normal' : ratio < 0.7 ? 'quieter than normal (squeeze-like)' : 'normal';
    const items = [['Candle size now', `${fmt(aNow, 2)} pts · ${vol}`]];
    if (h) {
      const perMin = h.dr ? h.dr.drift * 60 : NaN, p60 = 1 - Math.pow(1 - h.st.perTickRate, 60);
      items.push(['Spike every', `~${Math.round(h.st.intervals.mean)} ticks (median ${Math.round(h.st.intervals.median)})`],
        ['Spike size', `median ${fmt(h.st.magnitude.median, 2)} pts · 1 in 10 over ${fmt(h.st.magnitude.p90, 2)}`],
        ['Drift speed', `${fmt(perMin, 2)} pts per minute between spikes`],
        ['Spike in next minute', pct(p60)]);
    }
    el.innerHTML = `<div class="grid">${items.map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:16px">${v}</div></div>`).join('')}</div>` +
      `<p class="mute" style="margin:6px 0 0">${h ? `Spike and drift numbers come from ${h.n.toLocaleString()} live ticks stored on this phone; they stay very steady over time. A spike is never "due": the chance is the same every tick.` : 'Spike and drift numbers appear once the app has stored 20,000+ live ticks for this market (keep it open, or load older ticks in Markets).'} Candle size is from the replay candles.</p>`;
  },
  odds() {
    const el = $('#rpOdds'); if (!el || !this.c.length) return;
    const k = this.k, d = this.kind === 'boom' ? -1 : 1, a = Core.typicalAtr(this.c, k + 1);
    const so = this.strat && this.strat.trades.find(t => t.i <= k && t.exitI > k);
    let tp = +$('#rpTp').value, sl = +$('#rpSl').value, src = 'your practice settings';
    if (so) { tp = Math.abs(so.tp - so.entry); sl = Math.abs(so.entry - so.stop); src = 'the open strategy trade'; }
    else if (!(tp > 0 && sl > 0)) { tp = +(1 * a).toFixed(2); sl = +(1.5 * a).toFixed(2); src = '1 / 1.5 ATR'; }
    const o = Core.hitOdds(this.c, k, d, tp, sl, { maxHold: 48, lookback: 1000 });
    if (!o.n) { el.innerHTML = '<span class="mute">Not enough history yet.</span>'; return; }
    const take = o.lo > o.breakEven, maybe = o.p > o.breakEven, lot = +$('#rpLot').value || 0.2, pv = riskOpt().pv;
    const past = this.strat ? this.strat.trades.filter(t => t.exitI <= k) : [], pw = past.filter(t => t.usd > 0).length;
    el.innerHTML = `<div class="${take ? 'go' : maybe ? 'warn' : 'stop'}" style="margin-bottom:8px">${d > 0 ? 'Buy' : 'Sell'} for +${fmt(tp, 2)} pts with a ${fmt(sl, 2)}-pt stop: hit the target first ${pct(o.p)} of the time. You need ${pct(o.breakEven)} to break even. ${take ? 'Edge: take it.' : maybe ? 'Slightly above break-even but not proven: small size or skip.' : 'No edge here: skip it.'}</div>
      <div class="grid">${[['Target first', `${pct(o.p)} (${pct(o.lo)}–${pct(o.hi)})`], ['Break-even', pct(o.breakEven)], ['Expected per trade', `${fmt(o.evPts, 2)} pts · $${fmt(o.evPts * lot * pv, 2)} at ${lot} lots`], ['Cases checked', `${o.wins + o.losses} past candles`]].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:16px">${v}</div></div>`).join('')}</div>
      <p class="mute" style="margin:6px 0 0">Using ${src}.${past.length ? ` Your strategy so far in this replay: ${pw}/${past.length} won (${pct(pw / past.length)}).` : ''} Spikes are inside these candles, so they're counted.</p>`;
  },
  score() {
    const el = $('#rpScore'); if (!el || !this.strat) return;
    const N = +$('#rpN').value || 40, done = this.strat.trades.filter(t => t.exitI <= this.k), w = done.filter(t => t.usd > 0).length;
    const start = riskOpt().balance, bal = done.length ? done[done.length - 1].balAfter : start, net = bal - start;
    const wr = Core.wilson(w, done.length), avgW = w ? done.filter(t => t.usd > 0).reduce((s, t) => s + t.usd, 0) / w : 0, l = done.length - w, avgL = l ? -done.filter(t => t.usd <= 0).reduce((s, t) => s + t.usd, 0) / l : 0;
    const be = avgW + avgL > 0 ? avgL / (avgW + avgL) : NaN;
    let streak = 0, worst = 0; for (const t of done) { streak = t.usd > 0 ? 0 : streak + 1; worst = Math.max(worst, streak); }
    const total = this.strat.trades.length, open = this.strat.trades.find(t => t.i <= this.k && t.exitI > this.k);
    const finished = done.length >= N;
    el.innerHTML = `<div class="grid">${[['Trades', `${Math.min(done.length, N)} / ${N}`], ['Won', done.length ? `${w} (${pct(wr.p)})` : '–'], ['Balance', `$${fmt(bal, 2)}`], ['Net', `${net < 0 ? '−' : '+'}$${fmt(Math.abs(net), 2)}`]].map(([a, b]) => `<div class="kpi"><div class="l">${a}</div><div class="big" style="font-size:18px">${b}</div></div>`).join('')}</div>` +
      (open ? `<p class="acc" style="margin:6px 0">Open: ${esc(open.type)} (${open.grade}) ${open.lot} lots @ ${fmt(open.entry, 2)} · stop ${fmt(open.stop, 2)} · target ${fmt(open.tp, 2)}</p>` : '') +
      (finished ? (() => { const f = done.slice(0, N), fw = f.filter(t => t.usd > 0).length, fb = f[f.length - 1].balAfter, fr = Core.wilson(fw, N); return `<div class="${fb > start ? 'go' : 'stop'}">After ${N} trades: won ${fw} (${pct(fr.p)}), balance $${fmt(start, 2)} → $${fmt(fb, 2)}. Worst losing streak ${worst}. ${fb > start ? 'It made money on this stretch.' : 'It lost money on this stretch.'}</div><p class="mute">With only ${N} trades the true win rate could be anywhere from ${pct(fr.lo)} to ${pct(fr.hi)}. Restart from a different point and run it again; if it keeps winning, that means something.</p>`; })()
        : `<p class="mute">${done.length ? `Break-even win rate with these wins and losses: ${pct(be)}. ` : ''}${total < N ? `Only ${total} trades happen from this start point to the end of the data. Pick an earlier start, or loosen the grade filter.` : ''}</p>`);
    if (finished && !this.reported) { this.reported = true; this.pause(); }
  },
  draw(full) {
    const c = this.c, k = this.k; if (!c.length) return;
    if (full) this.series.setData(c.slice(Math.max(0, k - 300), k + 1)); else this.series.update(c[k]);
    const ev = this.strat && this.strat.trades.some(t => t.i === k || t.exitI === k);
    if (full || ev || k % 3 === 0) this.overlays();
    this.markers(); this.posText(); this.score(); if (full || k % 2 === 0 || (this.strat && this.strat.trades.some(t => t.i === k || t.exitI === k))) this.odds(); if (full || k % 10 === 0) this.habits();
    if (this.strat && this.timer && $('#rpPause').checked) { const nt = this.strat.trades.find(t => t.i === k && !this.seenOpen.has(t.i)); if (nt) { this.seenOpen.add(nt.i); this.pause(); toast(`${nt.type} (${nt.grade}) opened`); } }
    $('#rpInfo').textContent = `${App.info(this.sym).name} · candle ${k - 199} · ${ts(c[k].time)} · close ${fmt(c[k].close, 3)}`;
  },
  overlays() {
    for (const p of this.plines) this.series.removePriceLine(p); this.plines = [];
    for (const s of this.tls) this.chart.removeSeries(s); this.tls = [];
    const c = this.c, k = this.k, last = c[k].close;
    if ($('#rpLv').checked) {
      const lv = Core.horizontalLevels(c, Object.assign({ to: k + 1 }, Lv.opt())).sort((x, y) => x.price - y.price);
      const near = lv.filter(L => L.price > last).slice(0, 4).concat(lv.filter(L => L.price <= last).slice(-4));
      for (const L of near) this.plines.push(this.series.createPriceLine({ price: L.price, color: L.price > last ? '#ff5c6c' : '#2ecc8f', lineWidth: L.touches >= 5 ? 2 : 1, lineStyle: 2, title: L.touches + 'w' }));
    }
    if ($('#rpTl').checked) for (const T of Core.trendLines(c, Object.assign({ to: k + 1 }, Lv.opt()))) {
      if (T.i < k - 300) continue;
      const l = this.chart.addLineSeries({ color: T.type === 'R' ? '#ff8a3d' : '#3dd6ff', lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      l.setData([{ time: c[T.i].time, value: T.p0 }, { time: c[k].time, value: T.at(k) }]); this.tls.push(l);
    }
    const so = this.strat && $('#rpSt').checked && this.strat.trades.find(t => t.i <= k && t.exitI > k);
    if (so) { this.plines.push(this.series.createPriceLine({ price: so.entry, color: '#f5c542', lineWidth: 1, title: 'Strategy entry' })); this.plines.push(this.series.createPriceLine({ price: so.stop, color: '#ff5c6c', lineWidth: 1, lineStyle: 1, title: 'Strategy stop' })); this.plines.push(this.series.createPriceLine({ price: so.tp, color: '#2ecc8f', lineWidth: 1, lineStyle: 1, title: 'Strategy target' })); }
    if (this.pos) { this.plines.push(this.series.createPriceLine({ price: this.pos.entry, color: '#e6edf3', lineWidth: 1, title: 'You' })); if (this.pos.sl) this.plines.push(this.series.createPriceLine({ price: this.pos.sl, color: '#ff5c6c', lineWidth: 1, title: 'SL' })); if (this.pos.tp) this.plines.push(this.series.createPriceLine({ price: this.pos.tp, color: '#2ecc8f', lineWidth: 1, title: 'TP' })); }
  },
  markers() {
    const k = this.k, c = this.c, t0 = c[Math.max(0, k - 300)].time, mk = [];
    if ($('#rpSt').checked && this.strat) for (const t of this.strat.trades) {
      if (t.i > k || c[t.i].time < t0) continue;
      mk.push({ time: c[t.i].time, position: this.kind === 'boom' ? 'aboveBar' : 'belowBar', color: '#f5c542', shape: this.kind === 'boom' ? 'arrowDown' : 'arrowUp', text: `${t.grade} ${t.type.split(' ')[0]}` });
      if (t.exitI <= k) mk.push({ time: c[t.exitI].time, position: 'aboveBar', color: t.usd > 0 ? '#2ecc8f' : '#ff5c6c', shape: 'circle', text: (t.usd > 0 ? '+' : '') + fmt(t.pts, 1) + 'pt' });
    }
    for (const t of this.log) if (t.i >= 0 && c[t.i].time >= t0 && t.i <= k) mk.push({ time: c[t.i].time, position: 'belowBar', color: '#e6edf3', shape: 'square', text: 'You ' + (t.pnl > 0 ? '+' : '') + fmt(t.pnl, 2) });
    mk.sort((a, b) => a.time - b.time); this.series.setMarkers(mk);
  },
  step(n = 1) {
    if (!this.c.length) return;
    if (n < 0) { if (this.k > 200) { this.k--; this.draw(true); } return; }
    if (this.k >= this.c.length - 1) { this.pause(); toast('End of the data.'); return; }
    this.k++; this.manage(); this.draw(false);
  },
  manage() {
    const p = this.pos; if (!p) return; const k = this.c[this.k], d = p.dir;
    const low = d > 0 ? k.low : k.high, high = d > 0 ? k.high : k.low;
    if (p.sl != null && (low - p.sl) * d <= 0) { const gap = (p.sl - low) * d, a = Core.typicalAtr(this.c, this.k + 1); this.close(gap > a ? low : p.sl, gap > a ? 'spike through stop' : 'stop'); }
    else if (p.tp != null && (high - p.tp) * d >= 0) this.close(p.tp, 'target');
  },
  open(d) {
    if (!this.c.length) return; if (this.pos) { toast('Close your open trade first.'); return; }
    const e = this.c[this.k].close, sl = +$('#rpSl').value, tp = +$('#rpTp').value, lot = +$('#rpLot').value || 0.2;
    this.pos = { dir: d, entry: e, lot, i: this.k, sl: sl > 0 ? e - d * sl : null, tp: tp > 0 ? e + d * tp : null };
    this.overlays(); this.posText();
  },
  close(price, why = 'closed') {
    const p = this.pos; if (!p) return; price = price ?? this.c[this.k].close;
    const pnl = (price - p.entry) * p.dir * p.lot * riskOpt().pv; this.bal += pnl;
    this.log.unshift({ i: this.k, dir: p.dir, entry: p.entry, exit: price, lot: p.lot, pnl, why }); this.pos = null;
    this.overlays(); this.markers(); this.posText();
  },
  posText() {
    const p = this.pos, c = this.c[this.k];
    $('#rpPos').innerHTML = `Practice balance $${fmt(this.bal, 2)}` + (p && c ? ` · open ${p.dir > 0 ? 'BUY' : 'SELL'} ${p.lot} @ ${fmt(p.entry, 2)}: <span class="${(c.close - p.entry) * p.dir >= 0 ? 'up' : 'dn'}">$${fmt((c.close - p.entry) * p.dir * p.lot * riskOpt().pv, 2)}</span>` : '');
    const w = this.log.filter(t => t.pnl > 0).length;
    $('#rpLog').innerHTML = this.log.length ? `<p class="mute">${this.log.length} practice trades, ${w} won, net ${(n => (n < 0 ? '−$' : '$') + fmt(Math.abs(n), 2))(this.log.reduce((s, t) => s + t.pnl, 0))}</p><table class="stack"><thead><tr><th>Side</th><th>Lots</th><th>Entry → exit</th><th>Why</th><th>P/L</th></tr></thead><tbody>${this.log.slice(0, 10).map(t => `<tr><td>${t.dir > 0 ? 'BUY' : 'SELL'}</td><td>${t.lot}</td><td>${fmt(t.entry, 2)} → ${fmt(t.exit, 2)}</td><td>${esc(t.why)}</td><td class="${t.pnl > 0 ? 'up' : 'dn'}">$${fmt(t.pnl, 2)}</td></tr>`).join('')}</tbody></table>` : '';
  },
  play() { if (this.timer) return this.pause(); if (!this.c.length) return; $('#rpPlay').textContent = 'Pause'; this.timer = setInterval(() => this.step(1), 1000 / (+$('#rpSpeed').value || 3)); },
  pause() { clearInterval(this.timer); this.timer = null; const b = $('#rpPlay'); if (b) b.textContent = 'Play'; },
  bind() {
    $('#rpLoad').onclick = () => this.load(); $('#rpPlay').onclick = () => this.play();
    $('#rpStep').onclick = () => { this.pause(); this.step(1); }; $('#rpBack').onclick = () => { this.pause(); this.step(-1); };
    $('#rpSpeed').onchange = () => { if (this.timer) { this.pause(); this.play(); } };
    ['rpLv', 'rpTl', 'rpSt'].forEach(id => ($('#' + id).onchange = () => { if (this.c.length) { this.overlays(); this.markers(); } }));
    $('#rpBuy').onclick = () => this.open(1); $('#rpSell').onclick = () => this.open(-1); $('#rpClose').onclick = () => this.close(null, 'closed by you');
    ['rpDip', 'rpBrk', 'rpTlb', 'rpG'].forEach(id => ($('#' + id).onchange = () => { this.restrat(); if (this.c.length) this.draw(true); }));
    $('#rpN').onchange = () => { this.reported = false; this.score(); };
    ['rpTp', 'rpSl', 'rpLot'].forEach(id => $('#' + id).addEventListener('input', () => this.odds()));
    $('#rpRunN').onclick = () => {
      if (!this.c.length) { toast('Load candles first.'); return; }
      this.pause(); const N = +$('#rpN').value || 40, tr = this.strat.trades;
      const target = tr.length >= N ? tr[N - 1].exitI : (tr.length ? tr[tr.length - 1].exitI : this.c.length - 1);
      this.k = Math.max(this.k, Math.min(target, this.c.length - 1)); this.draw(true);
    };
    $('#rpRestart').onclick = () => { if (!this.c.length) return; this.pause(); this.k = this.k0; this.pos = null; this.log = []; this.bal = riskOpt().balance; this.restrat(); this.draw(true); };
    $('#lsRun').onclick = () => LS.run(); $('#cpRun').onclick = () => CP.run(); $('#cpEvo').onclick = () => CP.evolve();
    $('#cpGain').addEventListener('input', () => { $('#cpMin').value = Math.max(0, (+$('#cpGain').value || 0) - 2); });
    $('#lsReplay').onclick = () => { $('#rpSym').value = $('#bSym').value; $('#rpTf').value = $('#lsTf').value; UI.show('replay'); this.load($('#bSym').value, +$('#lsTf').value); };
  }
};

// ---------------- risk: lot size, compounding, daily stop ----------------
const Risk = {
  ids: ['rBal', 'rPct', 'rStop', 'rTp', 'rPv', 'rMin', 'rStep', 'rWin', 'dLoss', 'dWin', 'dCool'],
  bind() {
    const saved = load('risk', {});
    for (const id of this.ids) { if (saved[id] != null) $('#' + id).value = saved[id]; $('#' + id).addEventListener('input', () => { this.save(); this.render(); }); }
    $('#rSym').onchange = () => { $('#rStop').value = ''; this.render(); };
    $('#dAdd').onclick = () => { const v = +$('#dAmt').value; if (!isFinite(v) || !v) return; const d = this.day(); d.trades.push({ t: Date.now(), v }); save('day', d);
      if (v < 0) { const m = +$('#dCool').value || 0; if (m > 0) { clearTimeout(this.coolT); this.coolT = setTimeout(() => notify('conn', 'Cool-down over', 'You can trade again. Same lot size or smaller.'), m * 60000); } } $('#dAmt').value = ''; this.render(); };
    $('#dReset').onclick = () => { save('day', { date: new Date().toDateString(), start: +$('#rBal').value || 0, trades: [] }); this.render(); };
  },
  save() { const o = {}; for (const id of this.ids) o[id] = $('#' + id).value; save('risk', o); },
  day() { let d = load('day', null); if (!d || d.date !== new Date().toDateString()) { d = { date: new Date().toDateString(), start: +$('#rBal').value || 0, trades: [] }; save('day', d); } return d; },
  lot(bal, pct, dist, pv, min, step) { const raw = bal * pct / 100 / (dist * pv); const l = Math.floor(raw / step + 1e-9) * step; return { raw, lot: +l.toFixed(4), ok: l >= min }; },
  // Monte Carlo of N trades: each trade wins `tp` or loses `dist` points at the lot sized from the current balance.
  sim(bal, pct, dist, tp, pv, min, step, w, N, allIn) {
    let seed = 99; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const ends = []; let ruined = 0, doubled = 0;
    for (let r = 0; r < 2000; r++) {
      let b = bal;
      for (let k = 0; k < N; k++) {
        const L = allIn ? Math.floor(b / (dist * pv) / step) * step : this.lot(b, pct, dist, pv, min, step).lot;
        if (L < min) { ruined++; b = Math.min(b, 0); break; }
        b += rnd() < w ? L * tp * pv : -Math.min(b, L * dist * pv);
        if (b <= 0.01) { ruined++; b = 0; break; }
      }
      ends.push(b); if (b >= 2 * bal) doubled++;
    }
    return { median: Core.median(ends), ruined: ruined / 2000, doubled: doubled / 2000 };
  },
  render() {
    if (!$('#rSym').value) return;
    const s = $('#rSym').value, x = Store.d[s], kind = App.info(s).kind;
    let spike = null;
    if (kind && x && x.P.length > 5000) { const st = Core.spikeStudy(x.P.slice(-100000), null, kind); if (!st.insufficient) spike = st; }
    if (spike && !$('#rStop').value) $('#rStop').value = +spike.magnitude.median.toFixed(2);
    $('#rSpike').textContent = spike ? `${App.info(s).name}: median spike ${fmt(spike.magnitude.median, 2)} pts, 1 in 10 spikes is bigger than ${fmt(spike.magnitude.p90, 2)} pts. A spike jumps straight past a normal stop, so size for the spike, not the stop.` : 'Collect ticks for this market to get its spike sizes.';
    const v = id => +$('#' + id).value, bal = v('rBal'), pct = v('rPct'), dist = v('rStop'), tp = v('rTp'), pv = v('rPv') || 1, min = v('rMin') || 0.01, step = v('rStep') || 0.01, w = Math.min(0.999, Math.max(0, v('rWin') / 100));
    if (!(bal > 0 && pct > 0 && dist > 0 && tp > 0)) { $('#rOut').innerHTML = '<div class="warn">Fill in balance, risk %, stop distance and target.</div>'; this.dayRender(); return; }
    const L = this.lot(bal, pct, dist, pv, min, step), be = dist / (tp + dist), allInLot = Math.floor(bal / (dist * pv) / step) * step;
    const ladder = []; let b = bal; if (L.ok) for (let k = 0; k <= 40; k += 5) { if (k) for (let j = 0; j < 5; j++) b += this.lot(b, pct, dist, pv, min, step).lot * tp * pv; ladder.push([k, b, this.lot(b, pct, dist, pv, min, step).lot]); }
    const minBal = min * dist * pv / (pct / 100);
    const safe = this.sim(bal, pct, dist, tp, pv, min, step, w, 40, false), yolo = this.sim(bal, pct, dist, tp, pv, min, step, w, 40, true);
    const all40 = w ** 40;
    $('#rOut').innerHTML = (L.ok ? `<div class="go">Use ${L.lot} lot. If a spike hits, you lose about $${fmt(L.lot * dist * pv, 2)} (${pct}% of $${fmt(bal, 2)}).</div>` : `<div class="stop">Too small to trade this safely: ${pct}% risk allows ${fmt(L.raw, 3)} lot, but the minimum is ${min}. Lower the stop distance, raise the risk a little, or don't take this trade.</div>`) +
      `<div class="card"><div class="grid">${[['Lot at ' + pct + '% risk', L.ok ? L.lot : '—'], ['Win per trade', '$' + fmt(L.lot * tp * pv, 2)], ['Loss per spike', '$' + fmt(L.lot * dist * pv, 2)], ['Break-even win rate', (be * 100).toFixed(1) + '%'], ['"All in" lot', allInLot.toFixed(2)]].map(([l, q]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:19px">${q}</div></div>`).join('')}</div>
      <p class="mute">With a ${tp}-point target and a ${dist}-point spike risk you need to win more than ${(be * 100).toFixed(1)}% of trades just to break even. Your ${(w * 100).toFixed(1)}% is ${w > be ? '<b class="up">above</b>' : '<b class="dn">below</b>'} that.</p></div>
      <div class="card"><h3 style="margin-top:0">Compounding the safe way</h3><p class="mute">After every win the lot is recalculated from the new balance, so it grows as the account grows. If every trade won:</p>
      ${L.ok ? `<table class="stack"><thead><tr><th>After wins</th><th>Balance</th><th>Next lot</th></tr></thead><tbody>${ladder.map(([k, bb, l]) => `<tr><td>${k}</td><td>$${fmt(bb, 2)}</td><td>${l.toFixed(2)}</td></tr>`).join('')}</tbody></table>` : `<p><b>At ${pct}% risk you need at least $${fmt(minBal, 2)} to open the minimum ${min} lot on this market.</b></p>`}</div>
      <div class="card"><h3 style="margin-top:0">40 trades: ${pct}% risk vs all in</h3>
      <p>At a ${(w * 100).toFixed(0)}% win rate, the chance of winning all 40 trades in a row is <b>${(all40 * 100).toFixed(all40 < 0.01 ? 2 : 1)}%</b>. Going all in needs every single one to win.</p>
      <table class="stack"><thead><tr><th>2,000 simulated runs</th><th>Blown or stuck below min lot</th><th>Doubled or better</th><th>Typical end balance</th></tr></thead><tbody>
      ${L.ok ? `<tr><td>${pct}% risk, compounding</td><td>${(safe.ruined * 100).toFixed(1)}%</td><td>${(safe.doubled * 100).toFixed(1)}%</td><td>$${fmt(safe.median, 2)}</td></tr>` : `<tr><td>${pct}% risk, compounding</td><td colspan="3" class="mute">Balance too small for the minimum lot at this risk</td></tr>`}
      <tr><td>All in, compounding</td><td class="dn">${(yolo.ruined * 100).toFixed(1)}%</td><td>${(yolo.doubled * 100).toFixed(1)}%</td><td>$${fmt(yolo.median, 2)}</td></tr></tbody></table>
      <p class="mute">Uses your win rate, target and spike size above. It's maths on your inputs, not a promise about the market.</p></div>`;
    this.dayRender();
  },
  dayRender() {
    clearTimeout(this.tick); this.tick = setTimeout(() => { if (UI.tab === 'risk') this.dayRender(); }, 20000);
    const d = this.day(), start = d.start || +$('#rBal').value || 0, pnl = d.trades.reduce((a, t) => a + t.v, 0);
    const lossCap = start * (+$('#dLoss').value || 0) / 100, winCap = start * (+$('#dWin').value || 0) / 100;
    const done = lossCap > 0 && -pnl >= lossCap ? 'loss' : winCap > 0 && pnl >= winCap ? 'win' : '';
    const lastLoss = [...d.trades].reverse().find(t => t.v < 0), coolMs = (+$('#dCool').value || 0) * 60000, left = lastLoss ? lastLoss.t + coolMs - Date.now() : 0;
    const lastWin = d.trades.length && d.trades[d.trades.length - 1].v > 0;
    const rk = { bal: Math.max(0, start + pnl), pct: +$('#rPct').value || 2, pv: +$('#rPv').value || 1, min: +$('#rMin').value || 0.2, step: +$('#rStep').value || 0.01 };
    const lotFor = pts => this.lot(rk.bal, rk.pct, pts, rk.pv, rk.min, rk.step);
    const l3 = lotFor(25), l5 = lotFor(15);
    $('#dLots').innerHTML = `<div class="card" style="margin:8px 0 0"><b>Before your next trade</b><p style="margin:6px 0">Max lot right now: Crash 300 <b>${l3.ok ? l3.lot : 'too small'}</b> · Crash 500 <b>${l5.ok ? l5.lot : 'too small'}</b> <span class="mute">(${rk.pct}% of $${fmt(rk.bal, 2)}, sized for a 25 / 15-point spike)</span></p><p class="mute" style="margin:0">${lastWin ? 'You just won: same lot or smaller. Never bigger after a win.' : 'Put a stop-loss and take-profit on the order in MT5 before you tap Buy.'}</p></div>`;
    $('#dOut').innerHTML = (left > 0 && done !== 'loss' ? `<div class="stop">Cool-down: ${Math.ceil(left / 60000)} min left after your last loss. No trade until then.</div>` : '') + (done === 'loss' ? `<div class="stop">STOP. Daily loss limit hit (−$${fmt(-pnl, 2)}). Close MT5. No new deposit today.</div>` : done === 'win' ? `<div class="go">Target hit (+$${fmt(pnl, 2)}). Withdraw the profit and stop for today.</div>` : '') +
      `<div class="grid">${[['Started with', '$' + fmt(start, 2)], ['Today', (pnl >= 0 ? '+$' : '−$') + fmt(Math.abs(pnl), 2)], ['Loss left before stop', '$' + fmt(Math.max(0, lossCap + pnl), 2)], ['Trades', d.trades.length]].map(([l, q]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:19px">${q}</div></div>`).join('')}</div>`;
  }
};

// ---------------- charts ----------------
const Chart = {
  c: null, r: null, series: [], rsiS: null, data: [], tf: 'tick', last: null,
  ensure() {
    if (this.c || !window.LightweightCharts) return !!this.c;
    const o = { autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#9fb0bf', fontFamily: 'IBM Plex Sans' }, grid: { vertLines: { color: '#17212b' }, horzLines: { color: '#17212b' } }, rightPriceScale: { borderColor: '#24313e' }, timeScale: { borderColor: '#24313e', timeVisible: true, secondsVisible: true }, crosshair: { mode: 0 } };
    this.c = LightweightCharts.createChart($('#chart'), o);
    this.r = LightweightCharts.createChart($('#rsi'), Object.assign({}, o, { timeScale: { visible: false } }));
    this.c.timeScale().subscribeVisibleLogicalRangeChange(rg => { if (rg) this.r.timeScale().setVisibleLogicalRange(rg); });
    return true;
  },
  clear() { for (const s of this.series) this.c.removeSeries(s); this.series = []; if (this.rsiS) { this.r.removeSeries(this.rsiS); this.rsiS = null; } this.main = null; },
  async draw(keepView) {
    if (!this.ensure()) { $('#mInfo').textContent = 'Chart library failed to load (needs internet).'; return; }
    const s = $('#mSym').value; if (!s) return;
    const tf = $('#mTf').value, x = Store.get(s), kind = App.info(s).kind; this.tf = tf; this.sym = s;
    let data = [];
    if (tf === 'tick') {
      const n = Math.min(x.T.length, 4000); data = x.T.slice(-n).map((t, i) => ({ time: t, value: x.P[x.P.length - n + i] }));
    } else {
      const g = +tf, need = 300;
      const local = Core.candles(x.P, x.T, g);
      if (local.length >= need || D.status !== 'online') data = local.slice(-1500);
      else { try { data = await fetchCandles(s, g, 1000); } catch (e) { log('Candles: ' + e.message); data = local; } }
    }
    if (this.sym !== s || this.tf !== tf) return;
    this.clear(); this.data = data;
    if (!data.length) { $('#mInfo').textContent = 'No data yet for this market.'; return; }
    const closes = tf === 'tick' ? data.map(d => d.value) : data.map(d => d.close);
    if (tf === 'tick') this.main = this.c.addLineSeries({ color: '#5aa9ff', lineWidth: 2 });
    else this.main = this.c.addCandlestickSeries({ upColor: '#2ecc8f', downColor: '#ff5c6c', wickUpColor: '#2ecc8f', wickDownColor: '#ff5c6c', borderVisible: false });
    this.main.setData(data); this.series.push(this.main);
    const line = (vals, color) => { const l = this.c.addLineSeries({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false }); l.setData(data.map((d, i) => ({ time: d.time, value: vals[i] })).filter(p => isFinite(p.value))); this.series.push(l); };
    if ($('#iEma').checked) { line(Core.ema(closes, 20), '#f5c542'); line(Core.ema(closes, 50), '#c58cff'); }
    if ($('#iBb').checked) { const b = Core.bollinger(closes, 20, 2); line(b.up, '#4a6a85'); line(b.lo, '#4a6a85'); }
    if (tf !== 'tick') {
      const last = data[data.length - 1].close;
      if ($('#iTl').checked) for (const T of Core.trendLines(data.slice(0, -1), Lv.opt())) {
        const l = this.c.addLineSeries({ color: T.type === 'R' ? '#ff8a3d' : '#3dd6ff', lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
        l.setData([{ time: data[T.i].time, value: T.p0 }, { time: data[data.length - 1].time, value: T.at(data.length - 1) }]); this.series.push(l);
      }
      if ($('#iSq').checked) { const q = Core.squeezeAt(data, data.length - 2); if (q && q.ok) { this.main.createPriceLine({ price: q.hi, color: '#f5c542', lineWidth: 1, lineStyle: 1, title: 'Squeeze top' }); this.main.createPriceLine({ price: q.lo, color: '#f5c542', lineWidth: 1, lineStyle: 1, title: 'Squeeze bottom' }); } }
      if ($('#iSr').checked) {
        const map = await Lv.map(s).catch(() => []); if (this.sym !== s || this.tf !== tf || !this.main) return;
        const near = map.filter(L => L.price > last).slice(0, 4).concat(map.filter(L => L.price <= last).slice(-4));
        for (const L of near) this.main.createPriceLine({ price: L.price, color: L.price > last ? '#ff5c6c' : '#2ecc8f', lineWidth: L.tfs.length > 1 ? 2 : 1, lineStyle: 2, title: `${L.touches}w ${L.tfs.join('/')}` });
        const lst = map.filter(L => L.price > last).slice(0, 6).reverse().concat(map.filter(L => L.price <= last).slice(-6).reverse());
        Plan.render(s);
        $('#mLevels').innerHTML = lst.length ? `<table class="stack"><thead><tr><th>Level</th><th>Type</th><th>Wicks</th><th>Timeframes</th><th>Distance</th></tr></thead><tbody>${lst.map(L => `<tr><td>${fmt(L.price, 2)}</td><td class="${L.price > last ? 'dn' : 'up'}">${L.price > last ? 'Resistance' : 'Support'}</td><td>${L.touches}</td><td>${esc(L.tfs.join(' / '))}</td><td>${L.price > last ? '+' : ''}${fmt(L.price - last, 2)} pts</td></tr>`).join('')}</tbody></table>` : '<span class="mute">No levels with enough wick touches yet.</span>';
      }
    }
    if ($('#iSp').checked) {
      const st = Core.detectSpikes(x.P.slice(-60000), kind, 12), off = Math.max(0, x.P.length - 60000);
      const t0 = data[0].time, g = tf === 'tick' ? 1 : +tf, seen = new Set(), mk = [];
      for (const i of st.idx) { const t = x.T[off + i]; if (t < t0) continue; const bt = tf === 'tick' ? t : Math.floor(t / g) * g; if (seen.has(bt)) continue; seen.add(bt); mk.push({ time: bt, position: kind === 'crash' ? 'belowBar' : 'aboveBar', color: '#f5c542', shape: kind === 'crash' ? 'arrowDown' : 'arrowUp', text: '' }); }
      // live signal markers
      for (const sg of App.signals.filter(q => q.sym === s && q.entryT && q.entryT >= t0)) { const bt = tf === 'tick' ? sg.entryT : Math.floor(sg.entryT / g) * g; mk.push({ time: bt, position: sg.dir > 0 ? 'belowBar' : 'aboveBar', color: sg.dir > 0 ? '#2ecc8f' : '#ff5c6c', shape: 'circle', text: sg.dir > 0 ? 'BUY' : 'SELL' }); }
      mk.sort((a, b) => a.time - b.time); this.main.setMarkers(mk);
    }
    const open = (Signals.st[s] && Signals.st[s].open || []).find(g => g.state === 'open');
    if (open) { this.main.createPriceLine({ price: open.entry, color: '#e6edf3', lineWidth: 1, title: 'Entry' }); this.main.createPriceLine({ price: open.tp, color: '#2ecc8f', lineWidth: 1, title: 'TP' }); this.main.createPriceLine({ price: open.sl, color: '#ff5c6c', lineWidth: 1, title: 'SL' }); }
    const rv = Core.rsi(closes, 14);
    this.rsiS = this.r.addLineSeries({ color: '#c58cff', lineWidth: 1, priceLineVisible: false });
    this.rsiS.setData(data.map((d, i) => ({ time: d.time, value: rv[i] })).filter(p => isFinite(p.value)));
    this.rsiS.createPriceLine({ price: 70, color: '#4a5a6a', lineStyle: 2, lineWidth: 1 }); this.rsiS.createPriceLine({ price: 30, color: '#4a5a6a', lineStyle: 2, lineWidth: 1 });
    if (!keepView) this.c.timeScale().fitContent();
    this.last = data[data.length - 1];
    $('#mInfo').textContent = `${data.length} ${tf === 'tick' ? 'ticks' : 'candles'} shown · ${x.T.length.toLocaleString()} ticks stored for ${App.info(s).name}${x.earliestReached ? ' (earliest available reached)' : ''}`;
  },
  tick(q, e) {
    if (!this.main || !this.last) return;
    if (this.tf === 'tick') { if (e > this.last.time) { this.last = { time: e, value: q }; this.main.update(this.last); } return; }
    const g = +this.tf, bt = Math.floor(e / g) * g;
    if (bt > this.last.time) this.last = { time: bt, open: q, high: q, low: q, close: q };
    else if (bt === this.last.time) this.last = { time: bt, open: this.last.open, high: Math.max(this.last.high, q), low: Math.min(this.last.low, q), close: q };
    else return;
    this.main.update(this.last);
  }
};
// ---------------- spike lab ----------------
const Lab = {
  run() {
    const s = $('#sSym').value, x = Store.d[s];
    if (!App.info(s).kind) { $('#sOut').innerHTML = '<div class="warn">The spike lab is for Crash and Boom markets.</div>'; return; }
    if (!x || x.P.length < 2000) { $('#sOut').innerHTML = '<div class="warn">Not enough ticks stored for this market yet. Let it collect, or load older history from the Markets tab.</div>'; return; }
    const r = Core.spikeStudy(x.P, x.T, App.info(s).kind, { horizon: +$('#sH').value || 20, mult: +$('#sMult').value || 12 });
    $('#sOut').innerHTML = this.render(s, r);
  },
  render(s, r) {
    const nm = esc(App.info(s).name);
    if (r.insufficient) return `<div class="warn">${nm}: only ${r.spikes} spikes found in ${r.n.toLocaleString()} ticks — not enough to study. Collect more data.</div>`;
    const H = +$('#sH').value || 20, u = r.unconditional;
    const sig = r.conditional.filter(c => c.n >= 30 && c.pValue < 0.01 / r.conditional.length);
    const fit = r.geometricFit;
    const verdict = sig.length
      ? `<b class="acc">Some waiting times differ from the baseline</b> after a strict multiple-test correction (${sig.map(c => c.age + ' ticks').join(', ')}). Re-check on newer data before trusting it.`
      : `<b>No waiting time gives a statistically meaningful edge.</b> After ${r.conditional.map(c => c.age).join('/')} ticks without a spike, the chance of one in the next ${H} ticks is the same, within error, as at any random moment. Spikes behave as if they have no memory, so a spike is never "due".`;
    const maxH = Math.max(...r.hazard.map(h => h.hi));
    return `<div class="card"><h3 style="margin-top:0">${nm}: ${r.spikes.toLocaleString()} spikes in ${r.n.toLocaleString()} ticks</h3>
      <div class="grid">${[['Average gap', fmt(r.intervals.mean, 0) + ' ticks'], ['Median gap', fmt(r.intervals.median, 0) + ' ticks'], ['Shortest / longest', `${r.intervals.min} / ${r.intervals.max}`], ['Middle 80% of gaps', `${fmt(r.intervals.p10, 0)}–${fmt(r.intervals.p90, 0)}`], ['Median spike size', fmt(r.magnitude.median, 2) + ' pts'], ['Largest spike', fmt(r.magnitude.max, 2) + ' pts']].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:18px">${v}</div></div>`).join('')}</div>
      <p class="mute">Spike = tick move against the drift larger than ${fmt(r.threshold, 3)} pts (${$('#sMult').value}× the median tick move of ${fmt(r.medianMove, 4)}).</p></div>
      <div class="card"><h3 style="margin-top:0">Does waiting make a spike more likely?</h3><p>${verdict}</p>
      <p class="mute">Baseline: chance of a spike within ${H} ticks from any tick = <b>${pct(u.p)}</b> (95% CI ${pct(u.lo)}–${pct(u.hi)}, n=${u.n.toLocaleString()}). A no-memory model with the same average predicts ${pct(r.memorylessExpect)}.</p>
      <div class="scroll"><table><tr><th>After … ticks with no spike</th><th>Times seen</th><th>Spike in next ${H}</th><th>95% CI</th><th>vs baseline</th><th>p-value</th></tr>
      ${r.conditional.map(c => `<tr><td>${c.age}</td><td>${c.n.toLocaleString()}</td><td>${pct(c.p)}</td><td>${pct(c.lo)}–${pct(c.hi)}</td><td>${c.n ? fmt(c.lift, 2) + '×' : '–'}</td><td>${c.n ? fmt(c.pValue, 3) : '–'}</td></tr>`).join('')}</table></div>
      <p class="mute">Small samples (under ~100) give wide intervals; don't read much into them.</p></div>
      <div class="card"><h3 style="margin-top:0">Spike chance per tick by time since last spike</h3>
      <p class="mute">If spikes became "due", bars would grow to the right. The yellow mark is the overall average rate.</p>
      ${r.hazard.map(h => `<div class="bar"><span class="t">${h.from}–${h.to > 1e8 ? '∞' : h.to - 1}</span><span class="b"><i style="width:${(h.p / maxH) * 100}%"></i><u style="left:${(r.perTickRate / maxH) * 100}%"></u></span><span class="v">${pct(h.p)} <span class="mute">±${pct((h.hi - h.lo) / 2)}</span></span></div>`).join('')}
      ${fit ? `<p class="mute">Fit to a no-memory (geometric) gap distribution: χ²=${fmt(fit.chi, 1)}, df=${fit.df}, p=${fmt(fit.p, 3)} — ${fit.p > 0.05 ? 'consistent with no memory' : 'gaps deviate from a pure no-memory pattern; inspect the table above'}.</p>` : ''}</div>
      ${r.around ? `<div class="card"><h3 style="margin-top:0">Average price path around spikes</h3><p class="mute">Cumulative move over the 20 ticks before and after, averaged over ${r.around.count} spikes.</p>${svgPath(r.around.before.concat(r.around.after), 20)}</div>` : ''}`;
  },
  all() {
    const rows = S.selected.map(s => { const x = Store.d[s]; if (!x || x.P.length < 2000) return null; const r = Core.spikeStudy(x.P, x.T, App.info(s).kind, { horizon: +$('#sH').value || 20, mult: +$('#sMult').value || 12 }); return r.insufficient ? null : [s, r]; }).filter(Boolean);
    if (!rows.length) { $('#sOut').innerHTML = '<div class="warn">Not enough data on any market yet.</div>'; return; }
    $('#sOut').innerHTML = `<div class="card scroll"><table class="stack"><thead><tr><th>Market</th><th>Ticks</th><th>Spikes</th><th>Avg gap</th><th>Median gap</th><th>Median size</th><th>Baseline ${$('#sH').value}-tick</th><th>Memory test p</th></tr></thead><tbody>${rows.map(([s, r]) => `<tr><td>${esc(App.info(s).name)}</td><td>${r.n.toLocaleString()}</td><td>${r.spikes}</td><td>${fmt(r.intervals.mean, 0)}</td><td>${fmt(r.intervals.median, 0)}</td><td>${fmt(r.magnitude.median, 2)}</td><td>${pct(r.unconditional.p)}</td><td>${r.geometricFit ? fmt(r.geometricFit.p, 3) : '–'}</td></tr>`).join('')}</tbody></table></div>`;
  },
  sigStats() {
    const closed = App.signals.filter(g => g.outcome);
    if (!closed.length) { $('#sigStats').innerHTML = '<span class="mute">No completed signals yet. Every signal is kept here, wins and losses.</span>'; return; }
    const by = {};
    for (const g of closed) (by[g.grade === 'Unvalidated' ? 'Research (unvalidated)' : g.name] ||= []).push(g);
    $('#sigStats').innerHTML = '<div class="scroll"><table><tr><th>Strategy</th><th>Signals</th><th>Win rate (95% CI)</th><th>Targets / stops / expired</th><th>Net pts</th></tr>' + Object.entries(by).map(([k, a]) => { const w = Core.wilson(a.filter(g => g.pnl > 0).length, a.length); return `<tr><td>${esc(k)}</td><td>${a.length}</td><td>${pct(w.p)} (${pct(w.lo)}–${pct(w.hi)})</td><td>${a.filter(g => g.outcome === 'target').length} / ${a.filter(g => g.outcome === 'stop').length} / ${a.filter(g => g.outcome === 'expired').length}</td><td>${fmt(a.reduce((s, g) => s + g.pnl, 0), 2)}</td></tr>`; }).join('') + '</table></div>';
  }
};

// ---------------- validation ----------------
const Val = {
  grids(key, u) {
    const r = v => +v.toPrecision(3);
    const pts = a => a.map(k => r(k * u));
    return {
      drift: { wait: [3, 10, 30], tp: pts([3, 10, 30]), sl: pts([10, 30, 100]), hold: [30, 120] },
      due: { wait: [100, 200, 400], tp: pts([10, 30, 100]), sl: pts([5, 15, 40]), hold: [20, 60] },
      postspike: { wait: [1, 3, 10], tp: pts([3, 10, 30]), sl: pts([10, 30, 100]), hold: [60, 200] },
      emaRsi: { fast: [50], slow: [200], rsiN: [30], rsiLvl: [30, 40], tp: pts([3, 10, 30]), sl: pts([10, 30, 100]), hold: [120] }
    }[key];
  },
  async run(s, key, btn) {
    const x = Store.d[s];
    if (!x || x.P.length < 20000) { toast('Need at least 20,000 ticks on this market to validate. Load older history in Markets.'); return; }
    btn.disabled = true; btn.textContent = 'Validating…'; await new Promise(r => setTimeout(r, 30));
    const kind = App.info(s).kind, cost = +$('#bCost').value || 0;
    const u = Core.detectSpikes(x.P.slice(-50000), kind, 12).medianMove;
    const res = Core.walkForward(x.P, x.T, kind, key, this.grids(key, u), { folds: 3, cost, objective: $('#vWin').checked ? 'winrate' : 'ev' });
    res.at = Date.now(); res.ticks = x.P.length; res.cost = cost; res.objective = $('#vWin').checked ? 'win rate' : 'expected value';
    App.val[s + '|' + key] = res; DB.kvSet('val', App.val);
    log(`Validated ${Core.STRATS[key].name} on ${s}: ${res.grade} (OOS n=${res.oos.n || 0})`);
    UI.strategies();
  },
  render(v) {
    const o = v.oos;
    if (!o || !o.n) return '<div class="warn">Not enough trades in the unseen test periods to judge.</div>';
    const be = o.avgWin && o.avgLoss ? Math.abs(o.avgLoss) / (o.avgWin + Math.abs(o.avgLoss)) : NaN;
    return `<div class="grid">${[['Unseen-data trades', o.n.toLocaleString()], ['Win rate', `${pct(o.winRate.p)}`], ['Win rate 95% CI', `${pct(o.winRate.lo)}–${pct(o.winRate.hi)}`], ['Break-even win rate', pct(be)], ['Expected value / trade', fmt(o.ev, 4) + ' pts'], ['EV 95% CI', `${fmt(o.evCI[0], 3)} to ${fmt(o.evCI[1], 3)}`], ['Profit factor', fmt(o.pf, 2)], ['Max drawdown', fmt(o.maxDD, 2) + ' pts'], ['Max losing streak', o.maxConsecLosses]].map(([l, x]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:17px">${x}</div></div>`).join('')}</div>
    <p class="mute">${v.combos} parameter sets tried per fold, optimised for ${esc(v.objective)}, cost ${v.cost} pts/trade, ${v.ticks.toLocaleString()} ticks, validated ${new Date(v.at).toLocaleString()}. ${fmt(v.positiveShare * 100, 0)}% of parameter sets were profitable on the latest unseen window${v.positiveShare < 0.3 ? ' — a lone winner among losers is likely luck (overfitting)' : ''}.</p>
    <div class="scroll"><table><tr><th>Fold</th><th>Chosen params</th><th>Train win / EV</th><th>Test n</th><th>Test win / EV</th></tr>${v.rows.map(r => r.insufficient ? `<tr><td>${r.fold}</td><td colspan="4" class="mute">too few trades</td></tr>` : `<tr><td>${r.fold}</td><td>${esc(Object.entries(r.params).map(([a, b]) => a + ' ' + b).join(', '))}</td><td>${pct(r.train.winRate.p)} / ${fmt(r.train.ev, 3)}</td><td>${r.test.n}</td><td>${r.test.n ? pct(r.test.winRate.p) + ' / ' + fmt(r.test.ev, 3) : '–'}</td></tr>`).join('')}</table></div>`;
  }
};

// ---------------- backtest ----------------
const BT = {
  range(x) {
    const f = $('#bFrom').value ? new Date($('#bFrom').value).getTime() / 1000 : 0, t = $('#bTo').value ? new Date($('#bTo').value).getTime() / 1000 : Infinity;
    let a = 0, b = x.T.length; while (a < b && x.T[a] < f) a++; while (b > a && x.T[b - 1] > t) b--; return [a, b];
  },
  params() { const p = {}; for (const k in Core.STRATS[$('#bStrat').value].params) p[k] = +$('#bp-' + k).value; return p; },
  run() {
    const s = $('#bSym').value, x = Store.d[s], key = $('#bStrat').value;
    if (!x || x.P.length < 2000) { $('#bOut').innerHTML = '<div class="warn">Not enough stored ticks for this market.</div>'; return; }
    const [a, b] = this.range(x), cost = +$('#bCost').value || 0;
    const r = Core.backtest(x.P, x.T, App.info(s).kind, key, this.params(), { from: a, to: b, cost });
    r.sym = s; this.last = r;
    $('#bOut').innerHTML = (cost === 0 ? '<div class="warn">Cost is 0. Real trading pays a spread on every trade; enter your broker\'s spread in points for honest numbers.</div>' : '') + this.card(r, s, b - a);
  },
  card(r, s, nTicks) {
    if (!r.n) return '<div class="warn">No trades triggered in this range.</div>';
    const be = Math.abs(r.avgLoss) / (r.avgWin + Math.abs(r.avgLoss));
    const dd = []; let pk = 0; for (const e of r.curve) { pk = Math.max(pk, e); dd.push(e - pk); }
    return `<div class="card"><h3 style="margin-top:0">${esc(Core.STRATS[r.key].name)} on ${esc(App.info(s).name)}</h3>
    <p class="${r.ev > 0 ? 'up' : 'dn'}"><b>${r.ev > 0 ? 'Made' : 'Lost'} ${fmt(Math.abs(r.ev), 4)} pts per trade on average</b> over ${r.n.toLocaleString()} trades — win rate ${pct(r.winRate.p)} against a break-even of ${pct(be)}. This is in-sample; validate in Strategies before trusting it.</p>
    <div class="grid">${[['Trades', r.n.toLocaleString()], ['Won / lost', `${r.wins} / ${r.losses}`], ['Win rate (95% CI)', `${pct(r.winRate.lo)}–${pct(r.winRate.hi)}`], ['Profit factor', fmt(r.pf, 2)], ['Net', fmt(r.net, 2) + ' pts'], ['Avg win / loss', `${fmt(r.avgWin, 3)} / ${fmt(r.avgLoss, 3)}`], ['Max drawdown', fmt(r.maxDD, 2) + ' pts'], ['Max losing streak', r.maxConsecLosses], ['Max winning streak', r.maxConsecWins], ['Target / stop / expired', `${r.targets} / ${r.stops} / ${r.expired}`]].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="big" style="font-size:17px">${v}</div></div>`).join('')}</div>
    <h3>Equity (pts)</h3>${svgLine(r.curve, '#5aa9ff')}<h3>Drawdown (pts)</h3>${svgLine(dd, '#ff5c6c')}
    <h3>Last 100 trades</h3><div class="scroll"><table><tr><th>Entry time</th><th>Side</th><th>Entry</th><th>Exit</th><th>Outcome</th><th>P/L pts</th></tr>${r.trades.slice(-100).reverse().map(t => `<tr><td>${ts(t.t0)}</td><td class="${t.dir > 0 ? 'up' : 'dn'}">${t.dir > 0 ? 'BUY' : 'SELL'}</td><td>${t.entry}</td><td>${t.exit}</td><td>${t.outcome}</td><td class="${t.pnl > 0 ? 'up' : 'dn'}">${fmt(t.pnl, 3)}</td></tr>`).join('')}</table></div>
    <p class="mute">${nTicks.toLocaleString()} ticks tested. Fills at the tick after each signal; stop checked before target; no look-ahead.</p></div>`;
  },
  compare() {
    const s = $('#bSym').value, x = Store.d[s]; if (!x || x.P.length < 2000) return;
    const [a, b] = this.range(x), cost = +$('#bCost').value || 0, kind = App.info(s).kind;
    const rows = Object.keys(Core.STRATS).map(k => [k, Core.backtest(x.P, x.T, kind, k, {}, { from: a, to: b, cost })]);
    $('#bOut').innerHTML = `<div class="card scroll"><h3 style="margin-top:0">All strategies, default settings</h3><table class="stack"><thead><tr><th>Strategy</th><th>Trades</th><th>Win rate</th><th>EV / trade</th><th>Profit factor</th><th>Max DD</th></tr></thead><tbody>${rows.map(([k, r]) => `<tr><td>${esc(Core.STRATS[k].name)}</td><td>${r.n}</td><td>${r.n ? pct(r.winRate.p) : '–'}</td><td class="${r.ev > 0 ? 'up' : 'dn'}">${fmt(r.ev, 4)}</td><td>${fmt(r.pf, 2)}</td><td>${fmt(r.maxDD, 2)}</td></tr>`).join('')}</tbody></table><p class="mute">Defaults are in raw points and suit some markets better than others; use the scale guide.</p></div>`;
  },
  csv() { const r = this.last; if (!r) { toast('Run a backtest first.'); return; } exportCsv(`${r.sym}-${r.key}-trades.csv`, ['entry_time', 'exit_time', 'side', 'entry', 'exit', 'outcome', 'pnl_pts'], r.trades.map(t => [new Date(t.t0 * 1000).toISOString(), new Date(t.t1 * 1000).toISOString(), t.dir > 0 ? 'BUY' : 'SELL', t.entry, t.exit, t.outcome, +t.pnl.toFixed(6)])); }
};

// ---------------- small drawing + export helpers ----------------
function svgLine(v, color) {
  if (!v.length) return '';
  const W = 600, H = 160, mn = Math.min(0, ...v), mx = Math.max(0, ...v), sp = mx - mn || 1, step = Math.max(1, Math.floor(v.length / 600));
  const pts = []; for (let i = 0; i < v.length; i += step) pts.push(`${(i / (v.length - 1 || 1) * W).toFixed(1)},${(H - (v[i] - mn) / sp * H).toFixed(1)}`);
  pts.push(`${W},${(H - (v[v.length - 1] - mn) / sp * H).toFixed(1)}`);
  const z = H - (0 - mn) / sp * H;
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="height:160px;background:#0e141b;border-radius:8px"><line x1="0" x2="${W}" y1="${z}" y2="${z}" stroke="#33414f" stroke-dasharray="4 4"/><polyline fill="none" stroke="${color}" stroke-width="1.5" vector-effect="non-scaling-stroke" points="${pts.join(' ')}"/></svg><div class="mute">min ${fmt(mn, 2)} · max ${fmt(mx, 2)} · last ${fmt(v[v.length - 1], 2)}</div>`;
}
function svgPath(v, mid) {
  const W = 600, H = 140, mn = Math.min(...v), mx = Math.max(...v), sp = mx - mn || 1;
  const pts = v.map((y, i) => `${(i / (v.length - 1) * W).toFixed(1)},${(H - (y - mn) / sp * H).toFixed(1)}`).join(' ');
  const xm = mid / (v.length - 1) * W;
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="height:140px;background:#0e141b;border-radius:8px"><line x1="${xm}" x2="${xm}" y1="0" y2="${H}" stroke="#f5c542" stroke-dasharray="4 4"/><polyline fill="none" stroke="#5aa9ff" stroke-width="1.5" vector-effect="non-scaling-stroke" points="${pts}"/></svg><div class="mute">Left of the yellow line: before the spike (relative to the tick before it). Right: after (relative to the spike tick).</div>`;
}
function exportCsv(name, head, rows) {
  const q = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const text = [head, ...rows].map(r => r.map(q).join(',')).join('\n');
  try {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' })); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    toast(`Exported ${rows.length.toLocaleString()} rows`);
  } catch { navigator.clipboard && navigator.clipboard.writeText(text).then(() => toast('Copied CSV to clipboard')); }
}

window.CBL = { NX, EXP, ALT, CP, Today, AL, Res, App, Store, D, Core, Signals, Review, Plan, Lv, Risk, Replay, LS }; // for debugging in the console
App.init();
}
