/* Crash & Boom Lab — Auto-Lab evolution engine.
   Keeps a population of strategy settings per market and strategy family, breeds
   new variants from the best ones, and scores them ONLY on the older 70% of the
   data (training). The newest 30% is never used for searching: it is the exam.
   Fitness = average result per trade in R (multiples of the risk taken) minus one
   standard error, so a lucky handful of trades can't win. */
(function (root) {
  'use strict';
  // gene: [min, max, kind]  kind: 'int' | 'float' | 'log' | array of choices
  const SPACES = {
    drift:     { wait: [0, 60, 'int'], tp: [1, 40, 'log'], sl: [3, 250, 'log'], hold: [10, 600, 'log'] },
    postspike: { wait: [1, 30, 'int'], tp: [1, 40, 'log'], sl: [3, 250, 'log'], hold: [10, 600, 'log'] },
    due:       { wait: [20, 900, 'log'], tp: [3, 120, 'log'], sl: [2, 60, 'log'], hold: [5, 200, 'log'] },
    emaRsi:    { fast: [10, 120, 'int'], slow: [80, 500, 'int'], rsiN: [8, 60, 'int'], rsiLvl: [15, 45, 'int'], tp: [1, 40, 'log'], sl: [3, 250, 'log'], hold: [10, 600, 'log'] },
    levels:    { tf: [[300, 900, 1800]], setups: [[1, 2, 3, 4, 5, 6, 7]], minGrade: [['C', 'B', 'B+', 'A', 'A+']], maxHold: [6, 96, 'log'] },
    pattern:   { tf: [[300, 900, 1800]], pattern: [['engulf', 'pin', 'momentum']], momentum: [2, 5, 'int'], atLevel: [[0, 1]], slAtr: [0.3, 3, 'log'], rr: [0.2, 3, 'log'], maxHold: [3, 60, 'log'] }
  };
  SPACES.compLevels = { tf: [[300, 900, 1800]], setups: [[1, 2, 3, 4, 5, 6, 7]], minGrade: [['C', 'B', 'B+', 'A', 'A+']], maxHold: [3, 96, 'log'], slMul: [0.4, 3, 'log'] };
  SPACES.compPattern = { tf: [[300, 900, 1800]], pattern: [['engulf', 'pin', 'momentum']], momentum: [2, 5, 'int'], atLevel: [[0, 1]], maxHold: [3, 60, 'log'], slMul: [0.4, 3, 'log'] };
  // Compounding run: every winning trade is sized to make gainPct of the CURRENT balance at the target.
  // u = { gainPct, tpPts, slPts, pv, minLot, lotStep, maxLot, cost, dir, lv }
  function compoundRun(Core, c, src, p, u, range, skipFn, balance) {
    const lotFn = (bal, risk, tpDist) => bal * u.gainPct / 100 / ((tpDist - (u.cost || 0)) * u.pv);
    const base = Object.assign({}, u.lv, range, { balance, pv: u.pv, minLot: u.minLot, lotStep: u.lotStep, maxLot: u.maxLot, cost: u.cost, dir: u.dir, tpPts: u.tpPts, slPts: u.slPts * (p.slMul || 1), lotFn, skipFn });
    const r = src === 'levels'
      ? Core.levelStrategyScan(c, Object.assign(base, { setups: ['dip', 'breakout', 'trendline'].filter((_, i) => p.setups & (1 << i)), minGrade: p.minGrade, maxHold: Math.round(p.maxHold) }))
      : Core.patternScan(c, Object.assign(base, { pattern: p.pattern, momentum: p.momentum, atLevel: !!p.atLevel, maxHold: Math.round(p.maxHold) }));
    const trades = r.trades.filter(t => t.balBefore > 0);
    return { trades, pct: trades.map(t => t.usd / t.balBefore), logs: trades.map(t => Math.log(Math.max(1e-6, 1 + t.usd / t.balBefore))), end: r.endBalance, skipped: r.skippedTooSmall };
  }
  function compoundStats(pct, start, N, seed = 3) {
    const n = Math.min(N, pct.length), first = pct.slice(0, n); let bal = start, low = start;
    for (const x of first) { bal *= 1 + x; low = Math.min(low, bal); if (bal <= 0) { bal = 0; break; } }
    const g = n ? Math.exp(first.reduce((a, x) => a + Math.log(Math.max(1e-6, 1 + x)), 0) / n) - 1 : NaN;
    // Monte Carlo: reshuffle the real trade results (with replacement), N trades each run
    const r = rng(seed); let blown = 0, profit = 0; const ends = [];
    if (pct.length >= 5) for (let k = 0; k < 4000; k++) { let b = 1; for (let i = 0; i < N; i++) { b *= 1 + pct[Math.floor(r() * pct.length)]; if (b < 0.1) { blown++; b = 0; break; } } if (b > 1) profit++; ends.push(b); }
    ends.sort((a, b) => a - b);
    return { n, end: bal, low, perTrade: g, wins: first.filter(x => x > 0).length, mcBlown: ends.length ? blown / 4000 : NaN, mcProfit: ends.length ? profit / 4000 : NaN, mcMedian: ends.length ? ends[2000] * start : NaN };
  }
  const FAMILY_NAMES = { drift: 'Drift scalp', postspike: 'Post-spike rebound', due: 'Spike "due" counter', emaRsi: 'EMA trend + RSI pullback', levels: 'Your levels (dip / breakout / trendline)', pattern: 'Candle patterns' };
  const TICK_FAMILIES = ['drift', 'postspike', 'due', 'emaRsi'];

  function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
  function sampleGene(g, r) {
    if (Array.isArray(g[0])) { const ch = g[0]; return ch[Math.floor(r() * ch.length)]; }
    const [lo, hi, kind] = g;
    if (kind === 'log') return +Math.exp(Math.log(lo) + r() * (Math.log(hi) - Math.log(lo))).toPrecision(3);
    if (kind === 'int') return Math.round(lo + r() * (hi - lo));
    return +(lo + r() * (hi - lo)).toPrecision(3);
  }
  function mutateGene(v, g, r) {
    if (Array.isArray(g[0])) return r() < 0.5 ? sampleGene(g, r) : v;
    const [lo, hi, kind] = g; let x;
    if (kind === 'log') x = v * Math.exp((r() - 0.5) * 0.8); else x = v + (r() - 0.5) * (hi - lo) * 0.25;
    x = Math.min(hi, Math.max(lo, x)); return kind === 'int' ? Math.round(x) : +x.toPrecision(3);
  }
  function random(space, r) { const p = {}; for (const k in space) p[k] = sampleGene(space[k], r); return fix(p); }
  function mutate(p, space, r) { const q = Object.assign({}, p); let changed = false; for (const k in space) if (r() < 0.35) { q[k] = mutateGene(q[k], space[k], r); changed = true; } if (!changed) { const ks = Object.keys(space), k = ks[Math.floor(r() * ks.length)]; q[k] = mutateGene(q[k], space[k], r); } return fix(q); }
  function cross(a, b, space, r) { const q = {}; for (const k in space) q[k] = r() < 0.5 ? a[k] : b[k]; return fix(q); }
  function fix(p) { if (p.fast != null && p.slow != null && p.slow <= p.fast + 10) p.slow = p.fast + 20; return p; }
  const key = p => JSON.stringify(p);

  // R values -> fitness (mean - 1 SE), needs enough trades
  function fitness(Rs, minTrades = 30) {
    const n = Rs.length; if (n < minTrades) return { fit: -Infinity, n };
    let m = 0; for (const v of Rs) m += v; m /= n;
    let s = 0; for (const v of Rs) s += (v - m) ** 2; const se = Math.sqrt(s / (n - 1) / n);
    return { fit: m - se, meanR: m, se, n, win: Rs.filter(v => v > 0).length / n };
  }

  // One generation. evalFn(params) -> array of R per trade on TRAINING data only.
  function generation(state, family, evalFn, opt = {}) {
    const space = SPACES[family], size = opt.size ?? 14, keep = opt.keep ?? 5, r = rng((state.seed = (state.seed || 7) + 9973));
    state.pop = state.pop || []; state.gen = (state.gen || 0) + 1; state.tried = state.tried || 0;
    const seen = new Set(state.pop.map(x => key(x.params)));
    const add = p => { const k = key(p); if (!seen.has(k)) { seen.add(k); state.pop.push({ params: p }); } };
    if (state.pop.length === 0) while (state.pop.length < size) add(random(space, r));
    else {
      state.pop.sort((a, b) => b.fit - a.fit); state.pop = state.pop.slice(0, keep);
      let guard = 0;
      while (state.pop.length < size && guard++ < 200) {
        const u = r(), a = state.pop[Math.floor(r() * state.pop.length)].params, b = state.pop[Math.floor(r() * state.pop.length)].params;
        add(u < 0.15 ? random(space, r) : u < 0.4 ? cross(a, b, space, r) : mutate(a, space, r));
      }
    }
    for (const ind of state.pop) if (ind.fit === undefined) { const f = fitness(evalFn(ind.params), opt.minTrades); Object.assign(ind, f); state.tried++; }
    state.pop.sort((a, b) => b.fit - a.fit);
    const best = state.pop[0];
    if (best && isFinite(best.fit) && (!state.best || best.fit > state.best.fit || key(best.params) === key(state.best.params))) state.best = { params: best.params, fit: best.fit, meanR: best.meanR, n: best.n, win: best.win, gen: state.gen };
    return state;
  }

  // ---------- market conditions (regimes) ----------
  // Two features, each split into thirds using the TRAINING part only:
  //  wildness: recent average move size vs usual (calm / normal / wild)
  //  direction: recent slope of an EMA vs usual (ticks: slow / normal / fast drift; candles: down / flat / up)
  const VOL = ['calm', 'normal', 'wild'];
  function tickFeatures(P, med) {
    const n = P.length, vol = new Float32Array(n), slope = new Float32Array(n), cap = 5 * med; let s = 0, e = P[0]; const k = 2 / 601, ema = new Float64Array(n);
    for (let i = 1; i < n; i++) { const a = Math.min(Math.abs(P[i] - P[i - 1]), cap); s += a; if (i > 300) s -= Math.min(Math.abs(P[i - 300] - P[i - 301]), cap); vol[i] = s / Math.min(i, 300) / med; e = P[i] * k + e * (1 - k); ema[i] = e; slope[i] = i >= 300 ? (ema[i] - ema[i - 300]) / 300 / med : 0; }
    return { vol, slope };
  }
  function candleFeatures(c) {
    const n = c.length, vol = new Float32Array(n), slope = new Float32Array(n); let e = c[0].close; const k = 2 / 51; const ema = new Float64Array(n), tr = new Float64Array(n);
    for (let i = 1; i < n; i++) { tr[i] = Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close)); e = c[i].close * k + e * (1 - k); ema[i] = e; }
    let s = 0; for (let i = 1; i < n; i++) { s += tr[i]; if (i > 14) s -= tr[i - 14]; const atr = s / Math.min(i, 14); let s2 = 0, m = 0; for (let j = Math.max(1, i - 100); j <= i; j += 5) { s2 += tr[j]; m++; } const base = s2 / m || 1e-9; vol[i] = atr / base; slope[i] = i >= 5 ? (ema[i] - ema[i - 5]) / (base || 1e-9) : 0; }
    return { vol, slope };
  }
  function terciles(arr, from, to) { const v = []; const st = Math.max(1, Math.floor((to - from) / 5000)); for (let i = from; i < to; i += st) if (isFinite(arr[i])) v.push(arr[i]); v.sort((a, b) => a - b); return [v[Math.floor(v.length / 3)], v[Math.floor(2 * v.length / 3)]]; }
  function thresholds(F, from, to) { return { vol: terciles(F.vol, from, to), slope: terciles(F.slope, from, to) }; }
  const bucket = (x, t) => x < t[0] ? 0 : x < t[1] ? 1 : 2;
  function regimeAt(F, i, thr) { return 3 * bucket(F.vol[i], thr.vol) + bucket(F.slope[i], thr.slope); }
  function regimeName(r, candle) { return `${VOL[Math.floor(r / 3)]} · ${(candle ? ['down', 'flat', 'up'] : ['slow drift', 'normal drift', 'fast drift'])[r % 3]}`; }
  // From TRAINING trades only: which conditions did this strategy make money in?
  function regimeTable(Rs, regs) { const t = {}; Rs.forEach((v, i) => { const x = t[regs[i]] ||= { n: 0, sum: 0, win: 0 }; x.n++; x.sum += v; if (v > 0) x.win++; }); for (const k in t) { t[k].meanR = t[k].sum / t[k].n; t[k].winRate = t[k].win / t[k].n; } return t; }
  function allowedFrom(table, minN = 15) { return Object.keys(table).filter(k => table[k].n >= minN && table[k].meanR > 0).map(Number); }

  // ---------- learning from losses: entry features + skip rules ----------
  const TICK_FEATS = ['wildness', 'drift speed', 'ticks since the last spike', 'move over the last 50 ticks', 'time of day'];
  const CANDLE_FEATS = ['wildness', 'trend', 'signal candle size', 'biggest candle in the last 10', 'move over the last 10 candles', 'time of day'];
  const HOURS = ['00–06 UTC', '06–12 UTC', '12–18 UTC', '18–24 UTC'];
  function tickFeat(D, i) { // i = the tick the signal was taken on
    const age = D.ctx.age[i];
    return [D.F.vol[i], D.F.slope[i], age < 0 ? 99999 : age, (D.P[i] - D.P[Math.max(0, i - 50)]) / D.u, Math.floor((((D.T[i] % 86400) + 86400) % 86400) / 21600)];
  }
  function candleFeat(c, F, i) { // i = the signal candle (already closed)
    let base = 0, m = 0; for (let k = Math.max(1, i - 50); k <= i; k++) { base += c[k].high - c[k].low; m++; } base = base / m || 1e-9;
    let big = 0; for (let k = Math.max(0, i - 9); k <= i; k++) big = Math.max(big, c[k].high - c[k].low);
    return [F.vol[i], F.slope[i], (c[i].high - c[i].low) / base, big / base, (c[i].close - c[Math.max(0, i - 10)].close) / base, Math.floor((((c[i].time % 86400) + 86400) % 86400) / 21600)];
  }
  // Greedy: up to 2 "skip" rules, each removing one third of a feature (or one time-of-day block),
  // chosen to raise TRAINING fitness. Rules hold numeric bounds so they work on live data too.
  function learnRules(X, Rs, minKeep = 30) {
    const nf = X.length ? X[0].length : 0, hourIdx = nf - 1, cands = [];
    for (let f = 0; f < nf; f++) {
      if (f === hourIdx) { for (let h = 0; h < 4; h++) cands.push({ f, lo: h, hi: h + 1, cat: true }); continue; }
      const v = X.map(x => x[f]).filter(isFinite).sort((a, b) => a - b); if (v.length < 30) continue;
      const q1 = v[Math.floor(v.length / 3)], q2 = v[Math.floor(2 * v.length / 3)];
      cands.push({ f, lo: -Infinity, hi: q1, part: 'low' }, { f, lo: q1, hi: q2, part: 'middle' }, { f, lo: q2, hi: Infinity, part: 'high' });
    }
    const hit = (r, x) => x[r.f] >= r.lo && x[r.f] < r.hi;
    let rules = [], keep = Rs.map(() => true), cur = fitness(Rs, minKeep).fit;
    for (let step = 0; step < 2; step++) {
      let best = null;
      for (const r of cands) {
        const k2 = keep.map((k, i) => k && !hit(r, X[i])), R2 = Rs.filter((_, i) => k2[i]), f2 = fitness(R2, minKeep).fit;
        if (f2 > cur + 0.01 && (!best || f2 > best.fit)) best = { r, fit: f2, keep: k2 };
      }
      if (!best) break; rules.push(best.r); keep = best.keep; cur = best.fit;
    }
    return { rules, fit: cur };
  }
  const passRules = (rules, x) => !rules || rules.every(r => !(x[r.f] >= r.lo && x[r.f] < r.hi));
  function describeRule(r, candle) {
    const name = (candle ? CANDLE_FEATS : TICK_FEATS)[r.f];
    if (r.cat) return `skip trades at ${HOURS[r.lo]}`;
    const word = { low: 'in its lowest third', middle: 'in its middle third', high: 'in its highest third' }[r.part];
    const plain = { 'signal candle size': { high: 'when the signal candle is bigger than usual', low: 'when the signal candle is tiny' }, 'biggest candle in the last 10': { high: 'right after a big spike or candle', low: 'when the last 10 candles were all small' }, 'ticks since the last spike': { low: 'too soon after a spike', high: 'when it has been unusually long since a spike' }, wildness: { high: 'when the market is wild', low: 'when the market is very calm' }, 'move over the last 50 ticks': { high: 'after price has already run up', low: 'after price has just dropped' }, 'move over the last 10 candles': { high: 'after price has already run up', low: 'after price has just dropped' } }[name];
    return 'skip ' + ((plain && plain[r.part]) || `when ${name} is ${word}`);
  }

  // ---------- adapters to real data ----------
  // tick data: { P, T, kind, u (median tick move), ctx, split, cost }
  function tickParams(family, p, u) { const q = Object.assign({}, p); q.tp = +(p.tp * u).toPrecision(4); q.sl = +(p.sl * u).toPrecision(4); q.hold = Math.round(p.hold); return q; }
  function evalTick(Core, D, family, p, from, to) {
    const q = tickParams(family, p, D.u);
    // a target smaller than twice the spread can never pay: don't even test it
    if ((D.cost || 0) > 0 && q.tp < 2 * D.cost) return { R: [], times: [], idx: [], res: { trades: [] }, params: q };
    const r = Core.backtest(D.P, D.T, D.kind, family, q, { from, to, cost: D.cost || 0, ctx: D.ctx });
    return { R: (r.trades || []).map(t => t.pnl / q.sl), times: (r.trades || []).map(t => t.t1), idx: (r.trades || []).map(t => t.entryI), res: r, params: q };
  }
  // candle data: { byTf: {tf: candles}, dir, risk (balance, riskPct, pv, minLot, lotStep), lv (tol, minTouches), caches }
  function evalCandle(Core, D, family, p, part) {
    const c = D.byTf[p.tf]; if (!c || c.length < 400) return { R: [], res: null };
    const split = Math.floor(c.length * 0.7), range = part === 'train' ? { to: split } : { from: split };
    const cache = (D.caches[family + p.tf] ||= {});
    let r;
    if (family === 'levels') {
      const setups = ['dip', 'breakout', 'trendline'].filter((_, i) => p.setups & (1 << i));
      r = Core.levelStrategyScan(c, Object.assign({}, D.risk, D.lv, range, { cost: D.cost || 0, dir: D.dir, setups, minGrade: p.minGrade, maxHold: Math.round(p.maxHold), cache }));
    } else r = Core.patternScan(c, Object.assign({}, D.risk, D.lv, range, { cost: D.cost || 0, dir: D.dir, pattern: p.pattern, momentum: p.momentum, atLevel: !!p.atLevel, slAtr: p.slAtr, rr: p.rr, maxHold: Math.round(p.maxHold), cache }));
    return { R: r.trades.map(t => t.R), times: r.trades.map(t => t.t1), idx: r.trades.map(t => t.i), res: r, c };
  }
  // The exam: champion on the newest 30% only. Grade from R per trade.
  // Consistency: group the exam trades by day (UTC). A strategy only goes live if it
  // also made money on most days, not just in total. riskPct turns R into % of account.
  function exam(Core, Rs, times, riskPct = 2) {
    const m = Core.metrics(Rs.map(v => ({ pnl: v })));
    if (!m.n) return { n: 0, grade: 'No trade' };
    const day = {}; (times || []).forEach((t, i) => { const d = Math.floor(t / 86400); day[d] = (day[d] || 0) + Rs[i]; });
    const dv = Object.values(day), days = dv.length, posDays = dv.filter(v => v > 0).length;
    const avgDayPct = days ? dv.reduce((a, b) => a + b, 0) / days * riskPct : NaN, worstDayPct = days ? Math.min(...dv) * riskPct : NaN;
    let grade = m.n < 40 ? 'Invalid' : Core.grade(m);
    const consistent = days >= 5 && posDays / days >= 0.6;
    if ((grade === 'Strong' || grade === 'Moderate') && !consistent) grade = 'Weak (not consistent day to day)';
    return { n: m.n, winRate: m.winRate.p, winLo: m.winRate.lo, winHi: m.winRate.hi, meanR: m.ev, ciR: m.evCI, pf: m.pf, maxLosses: m.maxConsecLosses, days, posDays, avgDayPct, worstDayPct, consistent, grade };
  }

  const api = { compoundRun, compoundStats, tickFeat, candleFeat, learnRules, passRules, describeRule, TICK_FEATS, CANDLE_FEATS, tickFeatures, candleFeatures, thresholds, regimeAt, regimeName, regimeTable, allowedFrom, tickParams, evalTick, evalCandle, exam, SPACES, FAMILY_NAMES, TICK_FAMILIES, generation, fitness, random, mutate, rng };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Evolve = api;
})(typeof self !== 'undefined' ? self : this);
