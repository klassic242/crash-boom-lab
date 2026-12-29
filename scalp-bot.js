'use strict';
// Built file: KLA Scalp Bot. Source: setup-scanner/bot/main.js + src/scalp.js + src/core.js
const Core = (() => { const module = { exports: {} }; /* Crash & Boom Lab — analytics core.
   Pure functions, no DOM. Loaded by index.html and by tests (node).
   Every function works only on data passed in; nothing is fabricated. */
(function (root) {
  'use strict';

  // ---------- basic stats ----------
  const sum = a => a.reduce((s, x) => s + x, 0);
  const mean = a => (a.length ? sum(a) / a.length : NaN);
  function median(a) {
    if (!a.length) return NaN;
    const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function quantile(a, q) {
    if (!a.length) return NaN;
    const s = [...a].sort((x, y) => x - y);
    const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
    return s[lo] + (s[hi] - s[lo]) * (i - lo);
  }
  function stdev(a) {
    if (a.length < 2) return NaN;
    const m = mean(a);
    return Math.sqrt(sum(a.map(x => (x - m) ** 2)) / (a.length - 1));
  }

  // Wilson score interval for a proportion (95% default).
  function wilson(k, n, z = 1.96) {
    if (!n) return { p: NaN, lo: NaN, hi: NaN, n: 0 };
    const p = k / n, z2 = z * z, d = 1 + z2 / n;
    const c = (p + z2 / (2 * n)) / d;
    const h = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / d;
    return { p, lo: Math.max(0, c - h), hi: Math.min(1, c + h), n, k };
  }

  // Two-proportion z-test, returns two-sided p-value.
  function twoPropZ(k1, n1, k2, n2) {
    if (!n1 || !n2) return { z: NaN, p: NaN };
    const p = (k1 + k2) / (n1 + n2);
    const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
    if (!se) return { z: 0, p: 1 };
    const z = (k1 / n1 - k2 / n2) / se;
    return { z, p: 2 * (1 - normCdf(Math.abs(z))) };
  }
  function normCdf(x) {
    // Abramowitz-Stegun 26.2.17
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = 0.3989423 * Math.exp((-x * x) / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x > 0 ? 1 - p : p;
  }
  // Regularized upper incomplete gamma Q(a,x) for chi-square p-values.
  function gammaln(x) {
    const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
    let y = x, t = x + 5.5; t -= (x + 0.5) * Math.log(t);
    let s = 1.000000000190015;
    for (const k of c) s += k / ++y;
    return -t + Math.log((2.5066282746310005 * s) / x);
  }
  function gammaQ(a, x) {
    if (x <= 0) return 1;
    if (x < a + 1) { // series for P
      let ap = a, s = 1 / a, d = s;
      for (let i = 0; i < 500; i++) { ap++; d *= x / ap; s += d; if (Math.abs(d) < Math.abs(s) * 1e-12) break; }
      return 1 - s * Math.exp(-x + a * Math.log(x) - gammaln(a));
    }
    let b = x + 1 - a, c = 1e300, d = 1 / b, h = d; // continued fraction for Q
    for (let i = 1; i < 500; i++) {
      const an = -i * (i - a); b += 2;
      d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
      c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
      d = 1 / d; const del = d * c; h *= del; if (Math.abs(del - 1) < 1e-12) break;
    }
    return Math.exp(-x + a * Math.log(x) - gammaln(a)) * h;
  }
  const chiSqP = (chi, df) => (df > 0 ? gammaQ(df / 2, chi / 2) : NaN);

  // ---------- spikes ----------
  // kind: 'crash' (spikes are down jumps) or 'boom' (up jumps).
  // A spike is a tick move in the spike direction larger than `mult` x the
  // median absolute tick move. Returns indices into prices of the spike tick.
  function kindOf(symbol, name) {
    const s = (symbol + ' ' + (name || '')).toLowerCase();
    return s.includes('crash') ? 'crash' : s.includes('boom') ? 'boom' : null;
  }
  function detectSpikes(prices, kind, mult = 12) {
    const n = prices.length;
    if (n < 50) return { idx: [], threshold: NaN };
    const diffs = new Array(n - 1);
    for (let i = 1; i < n; i++) diffs[i - 1] = prices[i] - prices[i - 1];
    const m = median(diffs.map(Math.abs)) || 1e-9;
    const thr = m * mult, idx = [];
    for (let i = 1; i < n; i++) {
      const d = prices[i] - prices[i - 1];
      if (kind === 'crash' ? d < -thr : d > thr) idx.push(i);
    }
    return { idx, threshold: thr, medianMove: m };
  }

  // Full spike study over a tick series.
  function spikeStudy(prices, times, kind, opt = {}) {
    const mult = opt.mult ?? 12, horizon = opt.horizon ?? 20;
    const ages = opt.ages ?? [10, 20, 50, 100, 200, 300, 500];
    const { idx, threshold, medianMove } = detectSpikes(prices, kind, mult);
    const n = prices.length, out = { n, kind, threshold, medianMove, spikes: idx.length };
    if (idx.length < 3) return Object.assign(out, { insufficient: true });

    const intervals = [];
    for (let i = 1; i < idx.length; i++) intervals.push(idx[i] - idx[i - 1]);
    const mags = idx.map(i => Math.abs(prices[i] - prices[i - 1]));
    Object.assign(out, {
      intervals: { count: intervals.length, mean: mean(intervals), median: median(intervals), min: Math.min(...intervals), max: Math.max(...intervals), p10: quantile(intervals, 0.1), p90: quantile(intervals, 0.9), sd: stdev(intervals) },
      magnitude: { mean: mean(mags), median: median(mags), p90: quantile(mags, 0.9), max: Math.max(...mags), min: Math.min(...mags) },
      perTickRate: idx.length / (n - 1)
    });

    // age[i] = ticks since last spike at tick i (only defined after first spike)
    const age = new Int32Array(n).fill(-1);
    let last = -1, j = 0;
    for (let i = 0; i < n; i++) {
      if (j < idx.length && idx[j] === i) { last = i; j++; age[i] = 0; continue; }
      if (last >= 0) age[i] = i - last;
    }
    const isSpike = new Uint8Array(n); idx.forEach(i => (isSpike[i] = 1));
    // prefix count of spikes for O(1) "spike within (i, i+h]"
    const pre = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + isSpike[i];
    const spikeWithin = (i, h) => pre[Math.min(n, i + h + 1)] - pre[i + 1] > 0;

    // Unconditional: from every eligible tick, spike within next `horizon` ticks?
    let uk = 0, un = 0;
    for (let i = idx[0]; i + horizon < n; i++) { un++; if (spikeWithin(i, horizon)) uk++; }
    out.unconditional = wilson(uk, un);
    // Theoretical under memoryless (geometric) model with fitted rate
    const p = 1 / out.intervals.mean;
    out.memorylessExpect = 1 - (1 - p) ** horizon;

    // Conditional: at ticks where age is exactly k (first time reaching k since last spike)
    out.conditional = ages.map(k => {
      let ck = 0, cn = 0;
      for (let i = 0; i + horizon < n; i++) if (age[i] === k) { cn++; if (spikeWithin(i, horizon)) ck++; }
      const w = wilson(ck, cn), t = twoPropZ(ck, cn, uk, un);
      return Object.assign(w, { age: k, pValue: t.p, lift: w.p / out.unconditional.p });
    });

    // Hazard curve: per-tick spike probability by age bucket
    const buckets = opt.buckets ?? [1, 5, 10, 20, 50, 100, 200, 400, 800, 1600, 1e9];
    out.hazard = [];
    for (let b = 0; b < buckets.length - 1; b++) {
      let atRisk = 0, hits = 0;
      for (let i = 1; i < n; i++) {
        const a = age[i - 1];
        if (a >= buckets[b] - 1 && a < buckets[b + 1] - 1) { atRisk++; if (isSpike[i]) hits++; }
      }
      if (atRisk) out.hazard.push(Object.assign(wilson(hits, atRisk), { from: buckets[b], to: buckets[b + 1] }));
    }

    // Goodness of fit: intervals vs geometric(p) — chi-square on quantile bins
    const bins = Math.max(4, Math.min(10, Math.floor(intervals.length / 10)));
    if (intervals.length >= 40) {
      const edges = [0];
      for (let b = 1; b < bins; b++) edges.push(Math.ceil(Math.log(1 - b / bins) / Math.log(1 - p)));
      edges.push(Infinity);
      const cdf = x => (x === Infinity ? 1 : 1 - (1 - p) ** x);
      let chi = 0, used = 0;
      for (let b = 0; b < bins; b++) {
        const obs = intervals.filter(v => v > edges[b] && v <= edges[b + 1]).length;
        const exp = (cdf(edges[b + 1]) - cdf(edges[b])) * intervals.length;
        if (exp > 0) { chi += (obs - exp) ** 2 / exp; used++; }
      }
      out.geometricFit = { chi, df: used - 2, p: chiSqP(chi, used - 2) };
    }

    // Behaviour around spikes (average path, in units of median move)
    const W = 20, before = new Array(W).fill(0), after = new Array(W).fill(0); let cnt = 0;
    for (const s of idx) {
      if (s - W - 1 < 0 || s + W >= n) continue;
      cnt++;
      for (let k = 1; k <= W; k++) {
        before[W - k] += (prices[s - 1 - k] - prices[s - 1]);
        after[k - 1] += (prices[s + k] - prices[s]);
      }
    }
    if (cnt) out.around = { count: cnt, before: before.map(x => x / cnt), after: after.map(x => x / cnt) };
    out.spikeIdx = idx;
    if (times) out.spikeTimes = idx.map(i => times[i]);
    return out;
  }

  // ---------- candles & indicators ----------
  function candles(prices, times, sec) {
    const out = [];
    let cur = null;
    for (let i = 0; i < prices.length; i++) {
      const t = Math.floor(times[i] / sec) * sec, p = prices[i];
      if (!cur || cur.time !== t) { if (cur) out.push(cur); cur = { time: t, open: p, high: p, low: p, close: p, ticks: 1 }; }
      else { cur.high = Math.max(cur.high, p); cur.low = Math.min(cur.low, p); cur.close = p; cur.ticks++; }
    }
    if (cur) out.push(cur);
    return out;
  }
  function sma(a, n) { const o = new Array(a.length).fill(NaN); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; } return o; }
  function ema(a, n) { const o = new Array(a.length).fill(NaN), k = 2 / (n + 1); let e; for (let i = 0; i < a.length; i++) { e = i === 0 ? a[0] : a[i] * k + e * (1 - k); if (i >= n - 1) o[i] = e; } return o; }
  function rsi(a, n = 14) {
    const o = new Array(a.length).fill(NaN); let g = 0, l = 0;
    for (let i = 1; i < a.length; i++) {
      const d = a[i] - a[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
      if (i <= n) { g += up; l += dn; if (i === n) { g /= n; l /= n; o[i] = l ? 100 - 100 / (1 + g / l) : 100; } }
      else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; o[i] = l ? 100 - 100 / (1 + g / l) : 100; }
    }
    return o;
  }
  function atr(c, n = 14) {
    const o = new Array(c.length).fill(NaN); let a;
    for (let i = 1; i < c.length; i++) {
      const tr = Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
      if (i < n) a = (a || 0) + tr / n; else a = i === n ? (a + tr / n) : (a * (n - 1) + tr) / n;
      if (i >= n) o[i] = a;
    }
    return o;
  }
  function bollinger(a, n = 20, k = 2) {
    const m = sma(a, n), up = [], lo = [];
    for (let i = 0; i < a.length; i++) {
      if (i < n - 1) { up.push(NaN); lo.push(NaN); continue; }
      const s = stdev(a.slice(i - n + 1, i + 1)); up.push(m[i] + k * s); lo.push(m[i] - k * s);
    }
    return { mid: m, up, lo };
  }
  function macd(a, f = 12, s = 26, sig = 9) {
    const ef = ema(a, f), es = ema(a, s), line = a.map((_, i) => ef[i] - es[i]);
    const start = line.findIndex(x => !isNaN(x));
    const sg = new Array(a.length).fill(NaN);
    if (start >= 0) { const e = ema(line.slice(start), sig); e.forEach((v, i) => (sg[start + i] = v)); }
    return { line, signal: sg, hist: line.map((v, i) => v - sg[i]) };
  }

  // Market condition from candles (excludes spike candles' effect via median-based measures).
  function condition(c) {
    if (c.length < 60) return { label: 'Not enough data' };
    const cl = c.map(x => x.close), e20 = ema(cl, 20), e50 = ema(cl, 50), at = atr(c, 14), r = rsi(cl, 14);
    const i = c.length - 1;
    const atrNow = at[i], atrMed = median(at.slice(-100).filter(x => !isNaN(x)));
    const slope = (e20[i] - e20[i - 10]) / (atrNow || 1);
    const highs = c.slice(-30).map(x => x.high), lows = c.slice(-30).map(x => x.low);
    const range = (Math.max(...highs) - Math.min(...lows)) / (atrNow || 1);
    let label = 'No clear setup';
    if (atrNow > atrMed * 1.5) label = 'High volatility';
    else if (atrNow < atrMed * 0.6) label = 'Low volatility';
    else if (Math.abs(slope) > 1.5 && Math.sign(e20[i] - e50[i]) === Math.sign(slope)) label = 'Trending';
    else if (range < 6) label = 'Consolidating';
    if ((r[i] > 75 && slope < 0.3) || (r[i] < 25 && slope > -0.3)) label = 'Potential reversal';
    return { label, trend: slope > 0.5 ? 'Up' : slope < -0.5 ? 'Down' : 'Flat', rsi: r[i], atr: atrNow, atrRatio: atrNow / atrMed, slope };
  }

  // ---------- strategies (tick level, no look-ahead) ----------
  // Each strategy exposes signal(ctx,i) using only prices[0..i]; entry fills at
  // prices[i+1] (the next tick), so the signal tick's info is all that is used.
  // dir: +1 BUY, -1 SELL.  tp/sl in price points from entry. hold in ticks.
  const STRATS = {
    drift: {
      name: 'Drift scalp',
      about: 'Trades the slow drift between spikes (Crash drifts up → BUY, Boom drifts down → SELL). Enters after `wait` quiet ticks since the last spike, aims for a small target. The spike is the risk.',
      params: { wait: 5, tp: 1, sl: 3, hold: 60 },
      prep(ctx) { },
      signal(ctx, i, p) { return ctx.age[i] >= p.wait ? (ctx.kind === 'crash' ? 1 : -1) : 0; }
    },
    due: {
      name: 'Spike "due" counter',
      about: 'The popular idea: after `wait` ticks without a spike, enter in the spike direction expecting one soon. Included so the data can confirm or reject it.',
      params: { wait: 200, tp: 8, sl: 3, hold: 30 },
      prep() { },
      signal(ctx, i, p) { return ctx.age[i] === p.wait ? (ctx.kind === 'crash' ? -1 : 1) : 0; }
    },
    postspike: {
      name: 'Post-spike rebound',
      about: 'Right after a spike, trade the drift resuming (Crash BUY / Boom SELL).',
      params: { wait: 1, tp: 2, sl: 6, hold: 120 },
      prep() { },
      signal(ctx, i, p) { return ctx.age[i] === p.wait ? (ctx.kind === 'crash' ? 1 : -1) : 0; }
    },
    emaRsi: {
      name: 'EMA trend + RSI pullback',
      about: 'On rolling tick EMAs: with the drift (EMA fast above slow for Crash, below for Boom) and tick-RSI pulled back past a level, enter with the drift.',
      params: { fast: 50, slow: 200, rsiN: 30, rsiLvl: 40, tp: 2, sl: 4, hold: 120 },
      prep(ctx, p) { ctx.ef = ema(ctx.prices, p.fast); ctx.es = ema(ctx.prices, p.slow); ctx.r = rsi(ctx.prices, p.rsiN); },
      signal(ctx, i, p) {
        if (isNaN(ctx.es[i]) || isNaN(ctx.r[i])) return 0;
        if (ctx.kind === 'crash' && ctx.ef[i] > ctx.es[i] && ctx.r[i] < p.rsiLvl) return 1;
        if (ctx.kind === 'boom' && ctx.ef[i] < ctx.es[i] && ctx.r[i] > 100 - p.rsiLvl) return -1;
        return 0;
      }
    }
  };

  function makeCtx(prices, kind, mult) {
    const { idx } = detectSpikes(prices, kind, mult);
    const n = prices.length, age = new Int32Array(n).fill(-1);
    let last = -1, j = 0;
    for (let i = 0; i < n; i++) {
      if (j < idx.length && idx[j] === i) { last = i; j++; age[i] = 0; } else if (last >= 0) age[i] = i - last;
    }
    return { prices, kind, age, spikes: idx };
  }

  // Backtest on ticks [from, to). cost = spread/slippage in points per trade.
  function backtest(prices, times, kind, key, params, opt = {}) {
    const S = STRATS[key], p = Object.assign({}, S.params, params);
    const from = opt.from ?? 0, to = opt.to ?? prices.length, cost = opt.cost ?? 0;
    const ctx = opt.ctx || makeCtx(prices, kind, opt.mult ?? 12);
    S.prep(ctx, p);
    const trades = [];
    let i = from;
    while (i < to - 2) {
      const d = S.signal(ctx, i, p);
      if (!d) { i++; continue; }
      const e = i + 1, entry = prices[e];
      let exitI = -1, outcome = 'expired', pnl = 0;
      for (let k = e + 1; k < Math.min(to, e + 1 + p.hold); k++) {
        const move = (prices[k] - entry) * d;
        // Order matters only if both are hit on the same tick — impossible in one price; check SL first (conservative).
        if (move <= -p.sl) { exitI = k; outcome = 'stop'; pnl = move; break; }
        if (move >= p.tp) { exitI = k; outcome = 'target'; pnl = move; break; }
      }
      if (exitI < 0) { exitI = Math.min(to - 1, e + p.hold); pnl = (prices[exitI] - entry) * d; }
      pnl -= cost;
      trades.push({ dir: d, entryI: e, exitI, entry, exit: prices[exitI], t0: times ? times[e] : e, t1: times ? times[exitI] : exitI, outcome, pnl });
      i = exitI + 1; // one position at a time
    }
    return Object.assign({ trades, params: p, key }, metrics(trades));
  }

  function metrics(trades) {
    const n = trades.length;
    if (!n) return { n: 0 };
    const wins = trades.filter(t => t.pnl > 0), losses = trades.filter(t => t.pnl <= 0);
    const gw = sum(wins.map(t => t.pnl)), gl = -sum(losses.map(t => t.pnl));
    let eq = 0, peak = 0, dd = 0, cw = 0, cl = 0, mcw = 0, mcl = 0; const curve = [];
    for (const t of trades) {
      eq += t.pnl; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); curve.push(eq);
      if (t.pnl > 0) { cw++; cl = 0; } else { cl++; cw = 0; }
      mcw = Math.max(mcw, cw); mcl = Math.max(mcl, cl);
    }
    const pn = trades.map(t => t.pnl), sd = stdev(pn), ev = mean(pn);
    return {
      n, wins: wins.length, losses: losses.length, winRate: wilson(wins.length, n),
      pf: gl ? gw / gl : Infinity, net: eq, ev, evCI: [ev - 1.96 * sd / Math.sqrt(n), ev + 1.96 * sd / Math.sqrt(n)],
      avgWin: wins.length ? gw / wins.length : 0, avgLoss: losses.length ? -gl / losses.length : 0,
      maxDD: dd, maxConsecWins: mcw, maxConsecLosses: mcl, sharpePerTrade: sd ? ev / sd : NaN,
      targets: trades.filter(t => t.outcome === 'target').length, stops: trades.filter(t => t.outcome === 'stop').length,
      expired: trades.filter(t => t.outcome === 'expired').length, curve
    };
  }

  // Break-even win rate for given average win/loss sizes.
  const breakEven = (tp, sl) => sl / (tp + sl);

  // Chronological walk-forward: grid search on train window, evaluate on next test window.
  function walkForward(prices, times, kind, key, grid, opt = {}) {
    const folds = opt.folds ?? 3, trainFrac = opt.trainFrac ?? 0.6, minTrades = opt.minTrades ?? 30;
    const n = prices.length, ctx = makeCtx(prices, kind, opt.mult ?? 12);
    const combos = cartesian(grid);
    const seg = Math.floor(n / (folds + 1)), rows = [], oosTrades = [];
    // anchored: train [0, k*seg), test [k*seg, (k+1)*seg)
    for (let f = 1; f <= folds; f++) {
      const trEnd = f * seg, teEnd = Math.min(n, (f + 1) * seg);
      let best = null;
      for (const c of combos) {
        const r = backtest(prices, times, kind, key, c, { from: 0, to: trEnd, cost: opt.cost, ctx });
        if (r.n < minTrades) continue;
        const score = opt.objective === 'winrate' ? r.winRate.lo : r.ev;
        if (!best || score > best.score) best = { c, score, train: r };
      }
      if (!best) { rows.push({ fold: f, insufficient: true }); continue; }
      const test = backtest(prices, times, kind, key, best.c, { from: trEnd, to: teEnd, cost: opt.cost, ctx });
      oosTrades.push(...test.trades);
      rows.push({ fold: f, params: best.c, train: strip(best.train), test: strip(test), trainFrom: times ? times[0] : 0, trainTo: times ? times[trEnd - 1] : trEnd, testTo: times ? times[teEnd - 1] : teEnd });
    }
    const oos = metrics(oosTrades);
    const lastParams = [...rows].reverse().find(r => r.params)?.params || null;
    // Sensitivity: neighbours of the latest chosen params on the latest test window
    let sensitivity = [];
    if (lastParams) {
      const f = rows.length, trEnd = f * seg, teEnd = Math.min(n, (f + 1) * seg);
      sensitivity = combos.map(c => { const r = backtest(prices, times, kind, key, c, { from: trEnd, to: teEnd, cost: opt.cost, ctx }); return { params: c, n: r.n, ev: r.ev, winRate: r.n ? r.winRate.p : NaN }; })
        .filter(r => r.n > 0).sort((a, b) => b.ev - a.ev);
    }
    const posShare = sensitivity.length ? sensitivity.filter(r => r.ev > 0).length / sensitivity.length : 0;
    return { rows, combos: combos.length, oos: strip(oos), grade: grade(oos), lastParams, sensitivity: sensitivity.slice(0, 12), positiveShare: posShare };
  }
  const strip = r => { const { trades, curve, ...rest } = r; return rest; };
  function cartesian(g) {
    let out = [{}];
    for (const k of Object.keys(g)) out = out.flatMap(o => g[k].map(v => Object.assign({}, o, { [k]: v })));
    return out;
  }

  // Signal grade from out-of-sample evidence only.
  function grade(oos) {
    if (!oos || !oos.n) return 'No trade';
    if (oos.n < 30) return 'Invalid';
    // Only a positive expected value whose 95% interval stays above zero counts.
    if (oos.evCI[0] > 0 && oos.pf > 1.3 && oos.n >= 100) return 'Strong';
    if (oos.evCI[0] > 0) return 'Moderate';
    if (oos.ev > 0) return 'Weak'; // positive but could be luck: not armed for live signals
    return 'Invalid';
  }

  // ---------- wick-to-wick levels & counter-trendlines ----------
  // Swing wicks: a candle whose high (low) is the highest (lowest) of k candles each side.
  function swingIdx(c, k = 2, from = 0, to = c.length) {
    const hi = [], lo = [];
    for (let i = Math.max(from, k); i < to - k; i++) {
      let h = true, l = true;
      for (let j = 1; j <= k; j++) {
        if (c[i].high < c[i - j].high || c[i].high < c[i + j].high) h = false;
        if (c[i].low > c[i - j].low || c[i].low > c[i + j].low) l = false;
      }
      if (h) hi.push(i); if (l) lo.push(i);
    }
    return { hi, lo };
  }
  function typicalAtr(c, to = c.length) { const a = atr(c.slice(Math.max(0, to - 300), to), 14).filter(isFinite); return median(a) || 1e-9; }

  // Horizontal levels: wick highs/lows that line up at the same price (within tol).
  // Uses candles [from, to) only, so it can be rebuilt as time moves forward.
  function horizontalLevels(c, opt = {}) {
    const to = opt.to ?? c.length, from = opt.from ?? 0, k = opt.k ?? 2, minT = opt.minTouches ?? 3;
    const a = opt.atr ?? typicalAtr(c, to), tol = (opt.tol ?? 0.25) * a;
    const { hi, lo } = swingIdx(c, k, from, to);
    const pts = hi.map(i => ({ p: c[i].high, i })).concat(lo.map(i => ({ p: c[i].low, i }))).sort((x, y) => x.p - y.p);
    const cl = [];
    for (const p of pts) {
      const L = cl[cl.length - 1];
      if (L && p.p - L.ref <= tol) { L.m.push(p); L.ref = mean(L.m.map(x => x.p)); } else cl.push({ ref: p.p, m: [p] });
    }
    const last = c[to - 1].close;
    return cl.filter(x => x.m.length >= minT).map(x => {
      const idx = x.m.map(m => m.i);
      return { price: x.ref, touches: x.m.length, side: x.ref > last ? 'R' : 'S', firstT: c[Math.min(...idx)].time, lastT: c[Math.max(...idx)].time, lastIdx: Math.max(...idx), tol };
    });
  }

  // Trendlines through 2+ swing wicks with at least minTouches wicks on the line and
  // no candle CLOSE beyond it since its first point. Descending resistance /
  // ascending support are the "counter-trend" lines on Crash / Boom.
  function trendLines(c, opt = {}) {
    const to = opt.to ?? c.length, look = opt.lookback ?? 150, from = Math.max(0, to - look), k = opt.k ?? 2, minT = opt.minTouches ?? 3;
    const a = opt.atr ?? typicalAtr(c, to), tol = (opt.tol ?? 0.2) * a, out = [];
    const sw = swingIdx(c, k, from, to);
    for (const type of ['R', 'S']) {
      const pts = type === 'R' ? sw.hi : sw.lo, val = i => (type === 'R' ? c[i].high : c[i].low), cand = [];
      for (let p = 0; p < pts.length; p++) for (let q = p + 1; q < pts.length; q++) {
        const i = pts[p], j = pts[q]; if (j - i < 3) continue;
        const m = (val(j) - val(i)) / (j - i), f = t => val(i) + m * (t - i);
        if (Math.abs(m) < 0.02 * a) continue; // flat lines are horizontal levels
        let touches = 0, lastTouch = i;
        for (const r of pts) if (r >= i && Math.abs(val(r) - f(r)) <= tol) { touches++; lastTouch = r; }
        if (touches < minT) continue;
        let ok = true;
        for (let t = i; t < to; t++) if (type === 'R' ? c[t].close > f(t) + tol : c[t].close < f(t) - tol) { ok = false; break; }
        if (ok) cand.push({ type, i, m, p0: val(i), touches, lastTouch, tol, slope: m > 0 ? 'ascending' : 'descending' });
      }
      cand.sort((x, y) => y.touches - x.touches || y.lastTouch - x.lastTouch);
      const kept = [];
      for (const L of cand) {
        const v = L.p0 + L.m * (to - 1 - L.i);
        if (kept.some(K => Math.abs(K.p0 + K.m * (to - 1 - K.i) - v) <= 2 * tol)) continue;
        kept.push(L); if (kept.length >= (opt.max ?? 3)) break;
      }
      out.push(...kept);
    }
    return out.map(L => Object.assign(L, { at: t => L.p0 + L.m * (t - L.i), t0: c[L.i].time }));
  }

  // Does price respect the lines more than lines that mean nothing?
  // Walks forward through the test half, rebuilding lines from past candles only.
  // An "approach" = a candle's wick enters the line's band after the previous
  // candle stayed outside it. Held = price moves `R` x ATR away on the original
  // side before any candle CLOSES through the line (within N candles). Broke =
  // the close-through came first. Placebo = the same lines shifted up/down by
  // 1.5–4 ATR (same slope, same market, same moment).
  function respectTest(c, opt = {}) {
    const type = opt.type || 'h', N = opt.horizon ?? 12, R = opt.reward ?? 1, step = opt.rebuild ?? (type === 'h' ? 10 : 5);
    const start = Math.max(60, Math.floor(c.length * (opt.trainFrac ?? 0.5)));
    let seed = opt.seed ?? 7; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const res = { real: { held: 0, broke: 0 }, placebo: { held: 0, broke: 0 }, lines: 0 };
    let lines = [], placebo = [], a = 1;
    for (let j = start; j < c.length - 1; j++) {
      if ((j - start) % step === 0) {
        a = typicalAtr(c, j);
        const base = type === 'h'
          ? horizontalLevels(c, { to: j, atr: a, tol: opt.tol, minTouches: opt.minTouches }).map(L => ({ f: () => L.price, tol: L.tol }))
          : trendLines(c, { to: j, atr: a, tol: opt.tol, minTouches: opt.minTouches }).map(L => ({ f: L.at, tol: L.tol }));
        lines = base; res.lines += base.length;
        placebo = base.flatMap(L => [0, 1].map(() => { const off = (rnd() < 0.5 ? -1 : 1) * (1.5 + 2.5 * rnd()) * a; return { f: t => L.f(t) + off, tol: L.tol }; }));
      }
      const seen = { real: new Set(), placebo: new Set() };
      for (const [grp, set] of [['real', lines], ['placebo', placebo]]) for (const L of set) {
        const f0 = L.f(j - 1), f1 = L.f(j), tol = L.tol;
        const prevOutside = c[j - 1].low > f0 + tol || c[j - 1].high < f0 - tol;
        const enters = c[j].low <= f1 + tol && c[j].high >= f1 - tol;
        if (!prevOutside || !enters) continue;
        const key = Math.round(f1 / Math.max(tol, 1e-9)); if (seen[grp].has(key)) continue; seen[grp].add(key);
        const s = c[j - 1].close > f0 ? 1 : -1; let out = null;
        for (let t = j; t < Math.min(c.length, j + N); t++) {
          const f = L.f(t);
          if (s > 0 ? c[t].close < f - tol : c[t].close > f + tol) { out = 'broke'; break; }
          if (s > 0 ? c[t].high >= f + R * a : c[t].low <= f - R * a) { out = 'held'; break; }
        }
        if (out) res[grp][out]++;
      }
    }
    for (const g of ['real', 'placebo']) { const x = res[g]; x.n = x.held + x.broke; Object.assign(x, wilson(x.held, x.n)); }
    const z = twoPropZ(res.real.held, res.real.n, res.placebo.held, res.placebo.n);
    res.pValue = z.p; res.edge = res.real.p - res.placebo.p; res.testCandles = c.length - start;
    res.verdict = res.real.n < 30 ? 'Not enough touches to judge' : (z.p < 0.05 && res.edge > 0) ? 'Lines hold more than chance' : (z.p < 0.05 && res.edge < 0) ? 'Lines hold LESS than chance' : 'No difference from chance';
    return res;
  }

  // ---------- consolidation ("squeeze") and breakout runs ----------
  // Squeeze at candle i: the last `len` candles fit in a box no taller than
  // `box` x the long-run ATR, and short ATR has contracted below `contract` x long ATR.
  function squeezeAt(c, i, opt = {}) {
    const len = opt.len ?? 20, box = opt.box ?? 4, contract = opt.contract ?? 0.75;
    if (i < Math.max(len, 120)) return null;
    let hi = -Infinity, lo = Infinity;
    for (let t = i - len + 1; t <= i; t++) { hi = Math.max(hi, c[t].high); lo = Math.min(lo, c[t].low); }
    const aLong = typicalAtr(c, i + 1), aShort = median(atr(c.slice(i - len - 14, i + 1), 14).filter(isFinite));
    const ok = (hi - lo) <= box * aLong && aShort <= contract * aLong;
    return { ok, hi, lo, height: (hi - lo) / aLong, contraction: aShort / aLong, atr: aLong };
  }
  // For every breakout (candle BODY closes above the prior `len`-candle high),
  // measure what happened next: did price run `target` ATR up before falling
  // `risk` ATR below the entry close? Splits squeeze breakouts from ordinary ones.
  function breakoutStudy(c, opt = {}) {
    const len = opt.len ?? 20, N = opt.horizon ?? 30, target = opt.target ?? 3, risk = opt.risk ?? 1, dir = opt.dir ?? 1;
    const groups = { squeeze: [], plain: [] };
    for (let i = Math.max(len, 121); i < c.length - 1; i++) {
      let hi = -Infinity, lo = Infinity;
      for (let t = i - len; t < i; t++) { hi = Math.max(hi, c[t].high); lo = Math.min(lo, c[t].low); }
      const brk = dir > 0 ? c[i].close > hi && c[i].open <= hi : c[i].close < lo && c[i].open >= lo;
      if (!brk) continue;
      const sq = squeezeAt(c, i - 1, opt), a = sq ? sq.atr : typicalAtr(c, i), e = c[i].close;
      let out = 'neither', run = 0, worst = 0;
      for (let t = i + 1; t < Math.min(c.length, i + 1 + N); t++) {
        const up = dir > 0 ? (c[t].high - e) / a : (e - c[t].low) / a, dn = dir > 0 ? (e - c[t].low) / a : (c[t].high - e) / a;
        worst = Math.max(worst, dn);
        if (dn >= risk) { out = 'failed'; break; } // checked first: conservative
        run = Math.max(run, up);
        if (up >= target) { out = 'ran'; break; }
      }
      (sq && sq.ok ? groups.squeeze : groups.plain).push({ i, time: c[i].time, out, run, worst });
    }
    const sum = g => { const d = g.filter(x => x.out !== 'neither'); const k = d.filter(x => x.out === 'ran').length; return Object.assign(wilson(k, d.length), { breakouts: g.length, medianRun: median(g.map(x => x.run)) }); };
    const s = sum(groups.squeeze), p = sum(groups.plain), z = twoPropZ(s.k || 0, s.n, p.k || 0, p.n);
    const be = risk / (target + risk);
    return { squeeze: s, plain: p, pValue: z.p, breakEven: be, recent: groups.squeeze.slice(-5),
      verdict: s.n < 20 ? 'Not enough squeeze breakouts yet' : z.p < 0.05 && s.p > p.p ? 'Squeeze breakouts run more often than ordinary breakouts' : 'Squeezes give no extra edge over ordinary breakouts' };
  }

  // ---------- level strategies on candles, with risk-based sizing in dollars ----------
  // Walks forward candle by candle. Levels/trendlines are rebuilt every `rebuild` candles
  // from candles that have already closed. A signal on candle j fills at candle j+1's open.
  // Stop is checked before target inside a candle (conservative). If a candle drops more
  // than 1 ATR through the stop (a spike), the fill is the candle's extreme, not the stop.
  // opt: setups ['dip','breakout','trendline'], dir (+1 Crash buys / -1 Boom sells),
  //      balance, riskPct, pv ($ per point per lot), minLot, lotStep, maxHold, minGrade
  function levelStrategyScan(c, opt = {}) {
    const d = opt.dir ?? 1, setups = opt.setups ?? ['dip', 'breakout', 'trendline'], step = opt.rebuild ?? 5;
    const pv = opt.pv ?? 1, minLot = opt.minLot ?? 0.2, lotStep = opt.lotStep ?? 0.01, maxHold = opt.maxHold ?? 48;
    const order = ['C', 'B', 'B+', 'A', 'A+'], minG = order.indexOf(opt.minGrade ?? 'C');
    const start = Math.max(150, opt.from ?? 150), end = Math.min(c.length - 1, opt.to ?? c.length - 1);
    let bal = opt.balance ?? 1000, peak = bal, maxDD = 0, levels = [], lines = [], a = 1, pos = null, skipped = 0;
    const trades = [], curve = [], ema50 = ema(c.map(x => x.close), 50);
    const grade = (L, extra) => {
      let n = extra || 0;
      if (L.touches >= 5) n++; if (L.touches >= 8) n++;
      if (ema50[jNow] && ema50[jNow - 5] && (ema50[jNow] - ema50[jNow - 5]) * d > 0) n++;
      if (lines.some(T => Math.abs(T.at(jNow) - L.price) <= 2 * L.tol)) n++;
      return n >= 4 ? 'A+' : n === 3 ? 'A' : n === 2 ? 'B+' : n === 1 ? 'B' : 'C';
    };
    let jNow = start;
    const nextBeyond = (p) => levels.filter(L => (L.price - p) * d >= a).sort((x, y) => (x.price - y.price) * d)[0];
    for (let j = start; j < end; j++) {
      jNow = j;
      if (j === start || (opt.rebuildFn ? opt.rebuildFn(j) : j % step === 0)) { const mc = opt.cache && opt.cache[j]; if (mc) ({ a, levels, lines } = mc); else { a = typicalAtr(c, j + 1); levels = horizontalLevels(c, { from: opt.levelLook ? Math.max(0, j + 1 - opt.levelLook) : 0, to: j + 1, atr: a, tol: opt.tol, minTouches: opt.minTouches }); lines = trendLines(c, { to: j + 1, atr: a, tol: opt.tol, minTouches: opt.minTouches }); if (opt.cache) opt.cache[j] = { a, levels, lines }; } }
      // manage open position on candle j
      if (pos && j > pos.i) {
        const k = c[j], lowSide = d > 0 ? k.low : k.high, highSide = d > 0 ? k.high : k.low;
        let exit = null, why = '';
        if ((lowSide - pos.stop) * d <= 0) { const gap = (pos.stop - lowSide) * d; exit = gap > a ? lowSide : pos.stop; why = gap > a ? 'spike through stop' : 'stop'; }
        else if ((highSide - pos.tp) * d >= 0) { exit = pos.tp; why = 'target'; }
        else if (j - pos.i >= maxHold) { exit = k.close; why = 'time'; }
        if (exit != null) {
          const pts = (exit - pos.entry) * d - (opt.cost || 0), usd = pts * pos.lot * pv; bal += usd;
          trades.push(Object.assign(pos, { exitI: j, exit, pts, usd, why, R: pts / Math.max(1e-9, Math.abs(pos.entry - pos.stop)), balAfter: bal, t1: k.time }));
          pos = null; peak = Math.max(peak, bal); maxDD = Math.max(maxDD, peak > 0 ? (peak - bal) / peak : 0);
          if (bal <= 0) { bal = 0; curve.push({ time: k.time, value: bal }); break; }
        }
      }
      curve.push({ time: c[j].time, value: bal });
      if (pos || j + 1 >= (opt.live ? c.length : end)) continue; // live mode: a signal on the last closed candle enters on the forming one
      // look for a new setup on the candle that just closed (j)
      const k = c[j], p = c[j - 1]; let sig = null;
      if (setups.includes('dip')) for (const L of levels) {
        const touched = d > 0 ? k.low <= L.price + L.tol : k.high >= L.price - L.tol;
        const heldClose = (k.close - L.price) * d > 0 && (p.close - L.price) * d > 0;
        if (touched && heldClose) { const tp = nextBeyond(L.price); sig = { type: 'Dip at level', L, stop: L.price - d * (L.tol + 0.5 * a), tp: tp ? tp.price - d * tp.tol : null, g: grade(L, 0) }; break; }
      }
      if (!sig && setups.includes('breakout')) for (const L of levels) {
        if ((p.close - L.price) * d <= 0 && (k.close - L.price) * d > 0 && (k.close - k.open) * d > 0) { const tp = nextBeyond(L.price); sig = { type: 'Breakout close', L, stop: L.price - d * (L.tol + 0.5 * a), tp: tp ? tp.price - d * tp.tol : null, g: grade(L, 0) }; break; }
      }
      if (!sig && setups.includes('trendline')) for (const T of lines) {
        if (T.type !== (d > 0 ? 'R' : 'S')) continue;
        const v0 = T.at(j - 1), v1 = T.at(j);
        if ((p.close - v0) * d <= 0 && (k.close - v1) * d > T.tol) { const tp = nextBeyond(v1); sig = { type: 'Trendline break', L: { price: v1, tol: T.tol, touches: T.touches }, stop: v1 - d * (T.tol + 0.5 * a), tp: tp ? tp.price - d * tp.tol : null, g: grade({ price: v1, tol: T.tol, touches: T.touches }, 1) }; break; }
      }
      if (!sig) continue;
      if (opt.skipFn && opt.skipFn(j)) continue;
      const entry = c[j + 1].open;
      if (opt.slPts > 0) sig.stop = entry - d * opt.slPts;
      if (opt.tpPts > 0) sig.tp = entry + d * opt.tpPts;
      if (sig.tp == null) sig.tp = entry + d * 2 * a;
      if ((entry - sig.stop) * d <= 0 || (sig.tp - entry) * d <= 0) continue; // price already past stop/target at the open
      if (order.indexOf(sig.g) < minG) continue;
      const risk = (entry - sig.stop) * d;
      let lot = opt.lotFn ? opt.lotFn(bal, risk, Math.abs(sig.tp - entry)) : bal * (opt.riskPct ?? 2) / 100 / (risk * pv);
      lot = Math.floor(lot / lotStep + 1e-9) * lotStep; if (opt.maxLot) lot = Math.min(lot, opt.maxLot);
      if (lot < minLot) { skipped++; continue; }
      pos = { i: j + 1, t0: c[j + 1].time, type: sig.type, grade: sig.g, level: sig.L.price, entry, stop: sig.stop, tp: sig.tp, lot: +lot.toFixed(4), balBefore: bal };
    }
    const m = metrics(trades.map(t => ({ pnl: t.usd })));
    return Object.assign(m, { open: pos, trades, equity: curve, endBalance: bal, startBalance: opt.balance ?? 1000, maxDDPct: maxDD, skippedTooSmall: skipped, blown: bal <= 0 });
  }

  // ---------- odds meter ----------
  // Empirical: from candles before index k only, if you had entered at each past close,
  // how often did price reach +tp before -sl (stop checked first) within maxHold candles?
  function hitOdds(c, k, dir, tp, sl, opt = {}) {
    const hold = opt.maxHold ?? 48, look = opt.lookback ?? 1000;
    let win = 0, loss = 0, open = 0;
    for (let j = Math.max(1, k - look); j <= k - 1; j++) {
      const e = c[j].close; let out = 0;
      for (let t = j + 1; t <= Math.min(k, j + hold); t++) {
        const lo = dir > 0 ? (c[t].low - e) * dir : (c[t].high - e) * dir, hi = dir > 0 ? (c[t].high - e) * dir : (c[t].low - e) * dir;
        if (lo <= -sl) { out = -1; break; }
        if (hi >= tp) { out = 1; break; }
      }
      if (out > 0) win++; else if (out < 0) loss++; else open++;
    }
    const w = wilson(win, win + loss), be = sl / (tp + sl);
    return Object.assign(w, { wins: win, losses: loss, unresolved: open, breakEven: be, evPts: (win + loss) ? w.p * tp - (1 - w.p) * sl : NaN });
  }
  // Theoretical for Crash/Boom drift trades: chance the drift covers `pts` before the
  // next spike, if spikes have no memory. Needs the per-tick spike rate and drift per tick.
  function driftOdds(prices, kind, pts, mult = 12) {
    const st = detectSpikes(prices, kind, mult); if (st.idx.length < 5) return null;
    const isS = new Set(st.idx); let sum = 0, n = 0;
    for (let i = 1; i < prices.length; i++) if (!isS.has(i)) { sum += prices[i] - prices[i - 1]; n++; }
    const drift = Math.abs(sum / n), rate = st.idx.length / (prices.length - 1);
    if (!(drift > 0)) return null;
    const ticks = pts / drift;
    return { p: Math.pow(1 - rate, ticks), ticks, drift, rate, avgGap: 1 / rate };
  }

  // ---------- candle pattern strategies (price action) ----------
  // Patterns on the candle that just closed; entry at the next candle's open.
  // Stop = slAtr x ATR beyond entry, target = rr x stop distance. Optional: only at a wick level.
  function patternScan(c, opt = {}) {
    const d = opt.dir ?? 1, pat = opt.pattern ?? 'engulf', slAtr = opt.slAtr ?? 1, rr = opt.rr ?? 1, hold = opt.maxHold ?? 24, m = opt.momentum ?? 3;
    const pv = opt.pv ?? 1, minLot = opt.minLot ?? 0.2, lotStep = opt.lotStep ?? 0.01;
    const start = Math.max(150, opt.from ?? 150), end = Math.min(c.length - 1, opt.to ?? c.length - 1);
    let bal = opt.balance ?? 1000, pos = null, levels = [], a = 1, skipped = 0; const trades = [];
    for (let j = start; j < end; j++) {
      if (j === start || j % 10 === 0) { const mc = opt.cache && opt.cache['p' + j]; if (mc) ({ a, levels } = mc); else { a = typicalAtr(c, j + 1); levels = horizontalLevels(c, { to: j + 1, atr: a, minTouches: opt.minTouches ?? 3, tol: opt.tol }); if (opt.cache) opt.cache['p' + j] = { a, levels }; } }
      if (pos && j > pos.i) {
        const k = c[j], lo = d > 0 ? k.low : k.high, hi = d > 0 ? k.high : k.low; let exit = null, why = '';
        if ((lo - pos.stop) * d <= 0) { const gap = (pos.stop - lo) * d; exit = gap > a ? lo : pos.stop; why = gap > a ? 'spike through stop' : 'stop'; }
        else if ((hi - pos.tp) * d >= 0) { exit = pos.tp; why = 'target'; }
        else if (j - pos.i >= hold) { exit = k.close; why = 'time'; }
        if (exit != null) { const pts = (exit - pos.entry) * d - (opt.cost || 0), usd = pts * pos.lot * pv; bal += usd; trades.push(Object.assign(pos, { exitI: j, exit, pts, usd, why, R: pts / pos.risk, balAfter: bal, t1: k.time })); pos = null; if (bal <= 0) break; }
      }
      if (pos || j + 1 >= (opt.live ? c.length : end)) continue; // live mode: a signal on the last closed candle enters on the forming one
      const k = c[j], p = c[j - 1], body = Math.abs(k.close - k.open), range = k.high - k.low || 1e-9;
      let ok = false;
      if (pat === 'engulf') ok = (k.close - k.open) * d > 0 && (p.close - p.open) * d < 0 && (k.close - p.open) * d >= 0 && (k.open - p.close) * d <= 0;
      else if (pat === 'pin') { const tail = d > 0 ? Math.min(k.open, k.close) - k.low : k.high - Math.max(k.open, k.close); ok = tail >= 2 * body && tail >= 0.6 * range && (d > 0 ? k.close >= k.low + range / 2 : k.close <= k.high - range / 2); }
      else if (pat === 'momentum') { ok = true; for (let q = 0; q < m; q++) if ((c[j - q].close - c[j - q].open) * d <= 0) { ok = false; break; } }
      if (!ok) continue;
      if (opt.atLevel && !levels.some(L => Math.abs((d > 0 ? k.low : k.high) - L.price) <= L.tol)) continue;
      if (opt.skipFn && opt.skipFn(j)) continue;
      const entry = c[j + 1].open, risk = opt.slPts > 0 ? opt.slPts : slAtr * a, tpDist = opt.tpPts > 0 ? opt.tpPts : rr * risk;
      let lot = opt.lotFn ? opt.lotFn(bal, risk, tpDist) : bal * (opt.riskPct ?? 2) / 100 / (risk * pv);
      lot = Math.floor(lot / lotStep + 1e-9) * lotStep; if (opt.maxLot) lot = Math.min(lot, opt.maxLot);
      if (lot < minLot) { skipped++; continue; }
      pos = { i: j + 1, t0: c[j + 1].time, type: pat + (opt.atLevel ? ' at level' : ''), grade: '', entry, stop: entry - d * risk, tp: entry + d * tpDist, risk, lot: +lot.toFixed(4), balBefore: bal };
    }
    const mm = metrics(trades.map(t => ({ pnl: t.usd })));
    return Object.assign(mm, { open: pos, trades, endBalance: bal, startBalance: opt.balance ?? 1000, skippedTooSmall: skipped });
  }

  const api = { patternScan, hitOdds, driftOdds, levelStrategyScan, squeezeAt, breakoutStudy, swingIdx, horizontalLevels, trendLines, respectTest, typicalAtr, mean, median, quantile, stdev, wilson, twoPropZ, chiSqP, kindOf, detectSpikes, spikeStudy, candles, sma, ema, rsi, atr, bollinger, macd, condition, STRATS, makeCtx, backtest, metrics, breakEven, walkForward, cartesian, grade };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Core = api;
})(typeof self !== 'undefined' ? self : this);

; return module.exports; })();
/* KLA Scalp Bot — runs on GitHub Actions every ~10 minutes, with the phone closed.
   Uses the exact same scalp engine as setups.html. Paper trades only: it never places real trades.
   Secrets (GitHub → Settings → Secrets → Actions): TELEGRAM_TOKEN, TELEGRAM_CHAT_ID (optional).
   Never prints the token or chat id: workflow logs of a public repo are public. */
const fs = require('fs'), path = require('path');
const STATE_DIR = process.env.STATE_DIR || 'state', CFG_PATH = process.env.BOT_CONFIG || 'bot-config.json';
const T0 = Date.now(), now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- browser stand-ins the engine expects ----------
const MK = [
  { k: 'C300', label: 'Crash 300', re: /^crash 300/i, dir: 1 }, { k: 'C500', label: 'Crash 500', re: /^crash 500/i, dir: 1 },
  { k: 'C1000', label: 'Crash 1000', re: /^crash 1000/i, dir: 1 }, { k: 'B900', label: 'Boom 900', re: /^boom 900/i, dir: -1 }
];
const GRADES = ['C', 'B', 'B+', 'A', 'A+'];
const fmt = (x, d = 2) => (x == null || !isFinite(x)) ? '–' : (+x).toFixed(d);
const money = x => (x == null || !isFinite(x)) ? '–' : (x < 0 ? '-$' : '$') + Math.abs(x).toFixed(2);
const esc = s => String(s ?? ''), load = (k, d) => d, save = () => { };
const tstr = t => new Date(t * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const hm = t => new Date(t * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const toCandle = x => ({ time: +x.epoch, open: +x.open, high: +x.high, low: +x.low, close: +x.close });
const S = { mk: {} }; for (const m of MK) S.mk[m.k] = { spread: 0, minLot: 0.2, maxLot: 0, pv: 1 };

// ---------- Deriv connection (public data, no login) ----------
const ENDPOINTS = (process.env.DERIV_URL ? [process.env.DERIV_URL] : []).concat(['wss://api.derivws.com/trading/v1/options/ws/public', 'wss://ws.derivws.com/websockets/v3?app_id=1089']);
const D = {
  ws: null, id: 1, pending: new Map(),
  async connect() {
    let last;
    for (const url of ENDPOINTS) {
      try {
        await new Promise((res, rej) => {
          const ws = new WebSocket(url), to = setTimeout(() => { try { ws.close(); } catch (e) { } rej(new Error('timeout')); }, 15000);
          ws.onopen = () => { clearTimeout(to); this.ws = ws; res(); };
          ws.onerror = () => { clearTimeout(to); rej(new Error('connect failed')); };
          ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } const p = this.pending.get(m.req_id); if (p) { this.pending.delete(m.req_id); m.error ? p.rej(new Error(m.error.message || m.error.code)) : p.res(m); } };
          ws.onclose = () => { for (const [, p] of this.pending) p.rej(new Error('closed')); this.pending.clear(); };
        });
        const r = await this.send({ active_symbols: 'brief' });
        if ((r.active_symbols || []).some(x => /crash|boom/i.test(x.display_name || x.underlying_symbol_name || ''))) return r.active_symbols;
        throw new Error('no Crash/Boom on ' + url);
      } catch (e) { last = e; try { this.ws && this.ws.close(); } catch (x) { } this.ws = null; }
    }
    throw last;
  },
  send(req) {
    return new Promise((res, rej) => {
      if (!this.ws) return rej(new Error('not connected'));
      const id = this.id++, t = setTimeout(() => { if (this.pending.delete(id)) rej(new Error('Deriv did not answer')); }, 30000);
      this.pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify(Object.assign({}, req, { req_id: id })));
    });
  },
  close() { try { this.ws && this.ws.close(); } catch (e) { } }
};


/* Scalp mode: Sanchy's plan — levels from M30, trigger on an M1 (or M5) close, +2 point target,
   max 10 trades per 12-hour session, exit at the broker's 50% margin stop-out (no stop loss)
   or optional stop / time limit. Exits are simulated tick by tick on Deriv's real ticks. */
const LVN = { 300: 'M5', 900: 'M15', 1800: 'M30', 3600: 'H1' };
const SC = {
  mk: 'C500', ticks: {}, c30: {}, live: null, res: null, busy: false,
  cfg: Object.assign({ mk: 'C500', tp: 2, trig: 60, lvTf: 1800, room: 3, setups: ['dip', 'sweep', 'breakout', 'trendline', 'trend'], minGrade: 'B', maxTrades: 10, hours: 12, startHour: 6,
    cooldown: 0, stopAfterLoss: false, exit: 'stopout', slPts: 20, maxMin: 0, sizing: 'pct', lot: 0.2, pct: 2, bal: 100, lev: 400, soPct: 50, days: 3 }, load('scalp', {}))
};
if (SC.cfg.room == null) SC.cfg.room = 3;
if (!SC.cfg.v3) { SC.cfg.v3 = 1; if (!SC.cfg.setups.includes('sweep')) SC.cfg.setups.push('sweep'); }
if (!SC.cfg.v2) { SC.cfg.v2 = 1; if (!SC.cfg.setups.includes('trend')) SC.cfg.setups.push('trend'); }
const saveSC = () => save('scalp', SC.cfg);

// ---- data
async function fetchTicks(sym, fromT, onProg) {
  const chunks = []; let end = 'latest', guard = 0, total = 0;
  while (guard++ < 1200) {
    const r = await D.send({ ticks_history: sym, style: 'ticks', count: 5000, end, start: Math.max(1, fromT) });
    const h = r.history || {}, tt = h.times || [], pp = h.prices || [];
    if (!tt.length) break;
    chunks.push([tt, pp]); total += tt.length;
    if (onProg) onProg(total, +tt[0]);
    if (+tt[0] <= fromT || tt.length < 5000) break;
    end = +tt[0] - 1;
  }
  // chunks arrive newest first; each chunk is oldest→newest. Join, then drop duplicates.
  const t2 = [], p2 = []; let last = -1;
  for (let c = chunks.length - 1; c >= 0; c--) { const [tt, pp] = chunks[c]; for (let i = 0; i < tt.length; i++) { const t = +tt[i]; if (t <= last) continue; last = t; t2.push(t); p2.push(+pp[i]); } }
  return { t: t2, p: p2 };
}
async function fetchM30(sym, toT) { // candles of the level timeframe (M5/M15/M30/H1)
  const g = SC.cfg.lvTf || 1800;
  const r = await D.send({ ticks_history: sym, style: 'candles', granularity: g, count: 1500, end: toT ? toT : 'latest' });
  const a = (r.candles || []).map(toCandle); a.g = g; return a;
}
function buildCandles(tk, g) {
  const out = []; let cur = null;
  for (let i = 0; i < tk.t.length; i++) {
    const b = Math.floor(tk.t[i] / g) * g, p = tk.p[i];
    if (!cur || cur.time !== b) { if (cur) out.push(cur); cur = { time: b, open: p, high: p, low: p, close: p, i0: i, i1: i }; }
    else { cur.high = Math.max(cur.high, p); cur.low = Math.min(cur.low, p); cur.close = p; cur.i1 = i; }
  }
  if (cur) out.push(cur);
  return out;
}
const localSec = t => t - new Date(t * 1000).getTimezoneOffset() * 60;
const sessionKey = (t, cfg) => Math.floor((localSec(t) - cfg.startHour * 3600) / (cfg.hours * 3600));
const sessionStart = (key, cfg) => { const ls = key * cfg.hours * 3600 + cfg.startHour * 3600; return ls + new Date(ls * 1000).getTimezoneOffset() * 60; };

// ---- M30 context (levels, trendlines, trend) at a given time, cached per closed M30 candle
function ctxAt(c30, T, cache) {
  let k = -1; for (let lo = 0, hi = c30.length - 1; lo <= hi;) { const mid = (lo + hi) >> 1; if (c30[mid].time + (c30.g || 1800) <= T) { k = mid; lo = mid + 1; } else hi = mid - 1; }
  if (k < 60) return null;
  if (cache[k]) return cache[k];
  const a = Core.typicalAtr(c30, k + 1);
  const levels = Core.horizontalLevels(c30, { from: Math.max(0, k + 1 - 600), to: k + 1, atr: a });
  const lines = Core.trendLines(c30, { to: k + 1, atr: a });
  const e = Core.ema(c30.slice(Math.max(0, k - 300), k + 1).map(x => x.close), 50), n = e.length - 1;
  const slope = e[n] != null && e[n - 5] != null ? e[n] - e[n - 5] : 0;
  return (cache[k] = { k, a, levels, lines, slope, frac: x => k + 1 + (x - c30[k].time - (c30.g || 1800)) / (c30.g || 1800) });
}
function gradeOf(L, cx, d, extra, price) {
  let n = extra || 0; if (L.touches >= 5) n++; if (L.touches >= 8) n++;
  if (cx.slope * d > 0) n++;
  if (cx.lines.some(T => Math.abs(T.at(cx.frac(price)) - L.price) <= 2 * L.tol)) n++;
  return n >= 4 ? 'A+' : n === 3 ? 'A' : n === 2 ? 'B+' : n === 1 ? 'B' : 'C';
}
// trigger on closed candle j (of trigger timeframe)
function trigger(cs, j, cx, d, setups) {
  const k = cs[j], p = cs[j - 1], T = k.time + (cs[1] ? cs[1].time - cs[0].time : 60);
  if (setups.includes('sweep')) for (const L of cx.levels) {
    // swept: a wick went through the level in the last ~15 minutes; trigger: this candle closes back on the right side
    const gg = cs[1] ? cs[1].time - cs[0].time : 60, look = Math.max(3, Math.round(900 / gg)); let swept = false; for (let q = Math.max(1, j - look); q <= j; q++) if (d > 0 ? cs[q].low < L.price - L.tol : cs[q].high > L.price + L.tol) { swept = true; break; }
    if (swept && (p.close - L.price) * d <= 0 && (k.close - L.price) * d > 0) return { type: 'Liquidity sweep', L, g: gradeOf(L, cx, d, 1, T) };
  }
  if (setups.includes('dip')) for (const L of cx.levels) {
    const touched = d > 0 ? k.low <= L.price + L.tol : k.high >= L.price - L.tol, far = d > 0 ? k.low >= L.price - 3 * L.tol : k.high <= L.price + 3 * L.tol;
    if (touched && far && (k.close - L.price) * d > 0 && (k.close - k.open) * d >= 0) return { type: 'Dip at level', L, g: gradeOf(L, cx, d, 0, T) };
  }
  if (setups.includes('breakout')) for (const L of cx.levels) {
    if ((p.close - L.price) * d <= 0 && (k.close - L.price) * d > 0 && (k.close - k.open) * d > 0) return { type: 'Breakout close', L, g: gradeOf(L, cx, d, 0, T) };
  }
  if (setups.includes('trendline')) for (const TL of cx.lines) {
    if (TL.type !== (d > 0 ? 'R' : 'S')) continue;
    const v0 = TL.at(cx.frac(k.time)), v1 = TL.at(cx.frac(T));
    if ((p.close - v0) * d <= 0 && (k.close - v1) * d > 0) { const L = { price: v1, tol: TL.tol, touches: TL.touches }; return { type: 'Trendline break', L, g: gradeOf(L, cx, d, 1, T) }; }
  }
  if (setups.includes('trend') && cx.slope * d > 0 && (k.close - k.open) * d > 0 && (d > 0 ? k.close > p.high : k.close < p.low)) {
    const L = { price: k.close, tol: 0, touches: 0 }; return { type: 'Trend continuation', L, g: gradeOf(L, cx, d, 0, T) };
  }
  return null;
}
// nearest thing in the way of the drift: a horizontal level or the counter-trendline, ahead of price
function obstacle(cx, px, T, d) {
  let best = null;
  for (const L of cx.levels) { const dist = (L.price - px) * d; if (dist > 0 && (!best || dist < best.dist)) best = { dist, price: L.price, what: (d > 0 ? 'resistance' : 'support') + ` ${fmt(L.price, 2)} (${L.touches} wicks)` }; }
  for (const TL of cx.lines) { if (TL.type !== (d > 0 ? 'R' : 'S')) continue; const v = TL.at(cx.frac(T)), dist = (v - px) * d; if (dist > 0 && (!best || dist < best.dist)) best = { dist, price: v, what: `counter-trendline ${fmt(v, 2)}` }; }
  return best;
}

// ---- the engine. pickFn(j) can force entries at chosen candles (random baseline).
function scalpRun(tk, c30, m, cfg, opt = {}) {
  const d = m.dir, sp = S.mk[m.k], spread = +sp.spread || 0, cs = buildCandles(tk, cfg.trig), order = GRADES, minG = order.indexOf(cfg.minGrade);
  const cache = opt.cache || {}, trades = [], sess = new Map();
  let bal = cfg.bal, peak = bal, maxDD = 0, j = 2, lastExit = 0, blown = false, signals = [];
  const skip = { found: 0, grade: 0, busy: 0, full: 0, loss: 0, cool: 0, room: 0 }, skipped = [];
  const note = (j, sg, reason) => { if (!opt.pickFn && skipped.length < 400) skipped.push({ t: cs[j].time + cfg.trig, type: sg.type, g: sg.g, price: cs[j].close, reason }); };
  const from = opt.from || 0;
  for (; j < cs.length - 1 && !blown; j++) {
    const k = cs[j]; if (k.time < from) continue;
    const closeT = k.time + cfg.trig, cx = ctxAt(c30, closeT, cache); if (!cx) continue;
    let sig = opt.pickFn ? (opt.pickFn(j) ? { type: 'Random', L: { touches: 0 }, g: 'C' } : null) : trigger(cs, j, cx, d, cfg.setups);
    if (!sig) continue;
    skip.found++;
    if (!opt.pickFn && order.indexOf(sig.g) < minG) { skip.grade++; note(j, sig, `grade ${sig.g} is below ${cfg.minGrade}`); continue; }
    if (!opt.pickFn && cfg.room > 0) { const ob = obstacle(cx, k.close, closeT, d); if (ob && ob.dist < cfg.room) { skip.room++; note(j, sig, `only ${fmt(ob.dist, 1)} pts to ${ob.what}`); continue; } }
    if (!opt.pickFn) signals.push(j);
    const key = sessionKey(closeT, cfg), S0 = sess.get(key) || { key, n: 0, w: 0, l: 0, pts: 0, usd: 0, stopped: false, bal0: bal };
    sess.set(key, S0);
    if (S0.n >= cfg.maxTrades) { skip.full++; note(j, sig, `session already had ${cfg.maxTrades} trades`); continue; }
    if (S0.stopped) { skip.loss++; note(j, sig, 'session stopped after a loss'); continue; }
    if (closeT < lastExit + cfg.cooldown * 60) { skip.cool++; note(j, sig, 'waiting between trades'); continue; }
    // entry on the first tick after the trigger candle closes
    let i = cs[j + 1] ? cs[j + 1].i0 : -1; if (i < 0) break;
    const entry = tk.p[i], t0 = tk.t[i];
    let lot = cfg.sizing === 'fixed' ? cfg.lot : Math.floor(bal * cfg.pct / 100 / cfg.tp * 100 + 1e-9) / 100, forced = false;
    if (lot < sp.minLot) { lot = sp.minLot; forced = true; } if (sp.maxLot > 0) lot = Math.min(lot, sp.maxLot);
    const margin = lot * entry / (cfg.lev || 400), soLoss = bal - cfg.soPct / 100 * margin; // $ loss that triggers the stop-out
    let exit = null, why = '', ex = i, worst = 0;
    for (let q = i + 1; q < tk.t.length; q++) {
      const pts = (tk.p[q] - entry) * d - spread; worst = Math.min(worst, pts);
      if (pts >= cfg.tp) { exit = pts; why = 'target'; ex = q; break; }
      if (-pts * lot * sp.pv >= soLoss) { exit = pts; why = 'stop-out'; ex = q; break; }
      if (cfg.exit === 'pts' && pts <= -cfg.slPts) { exit = pts; why = 'stop'; ex = q; break; }
      if (cfg.maxMin > 0 && tk.t[q] - t0 >= cfg.maxMin * 60) { exit = pts; why = 'time'; ex = q; break; }
    }
    if (exit == null) { // still open at the end of the data
      const pts = (tk.p[tk.p.length - 1] - entry) * d - spread;
      trades.push({ open: true, t0, entry, lot, forced, type: sig.type, grade: sig.g, level: sig.L.price, now: pts, soPts: soLoss / (lot * sp.pv), session: key, isNew: j === cs.length - 2 });
      break;
    }
    const usd = exit * lot * sp.pv; bal += usd; if (bal <= 0) { bal = 0; blown = true; }
    const tr = { t0, t1: tk.t[ex], secs: tk.t[ex] - t0, entry, lot, forced, type: sig.type, grade: sig.g, level: sig.L.price, pts: exit, usd, bal, why, worst, session: key };
    trades.push(tr); lastExit = tk.t[ex];
    S0.n++; S0.pts += exit; S0.usd += usd; if (exit > 0) S0.w++; else { S0.l++; if (cfg.stopAfterLoss) S0.stopped = true; }
    peak = Math.max(peak, bal); maxDD = Math.max(maxDD, peak > 0 ? (peak - bal) / peak : 0);
    // skip candles that were inside the trade
    while (j + 1 < cs.length - 1 && cs[j + 1].time + cfg.trig <= tk.t[ex]) {
      j++; if (opt.pickFn) continue;
      const cx2 = ctxAt(c30, cs[j].time + cfg.trig, cache), s2 = cx2 && trigger(cs, j, cx2, d, cfg.setups);
      if (s2 && order.indexOf(s2.g) >= minG) { const ob = cfg.room > 0 && obstacle(cx2, cs[j].close, cs[j].time + cfg.trig, d); if (!ob || ob.dist >= cfg.room) { skip.found++; skip.busy++; note(j, s2, 'a trade was still open'); } }
    }
  }
  const closed = trades.filter(t => !t.open);
  return { cs, trades, closed, open: trades.find(t => t.open) || null, bal, maxDD, blown, sess: [...sess.values()].filter(s => s.n), signals, why: skip, skipped };
}
function summarize(r) {
  const c = r.closed, w = c.filter(t => t.pts > 0), secs = w.map(t => t.secs).sort((a, b) => a - b);
  return { n: c.length, w: w.length, wr: c.length ? w.length / c.length : NaN, avg: c.length ? c.reduce((s, t) => s + t.pts, 0) / c.length : NaN,
    so: c.filter(t => t.why === 'stop-out').length, stop: c.filter(t => t.why === 'stop').length, time: c.filter(t => t.why === 'time').length,
    medSecs: secs.length ? secs[secs.length >> 1] : NaN, worstLoss: c.length ? Math.min(...c.map(t => t.usd)) : NaN };
}
// what the market itself does: drops per tick, average drop, drift per minute
function marketFacts(tk, d) {
  const n = tk.p.length; if (n < 1000) return null;
  const mv = []; for (let i = 1; i < n; i++) mv.push(tk.p[i] - tk.p[i - 1]);
  const absm = mv.map(Math.abs).sort((a, b) => a - b), med = absm[absm.length >> 1] || 1e-9;
  let drops = 0, dropSum = 0, drift = 0, dn = 0;
  for (const x of mv) { if (x * d < -8 * med) { drops++; dropSum += -x * d; } else { drift += x * d; dn++; } }
  const secs = tk.t[n - 1] - tk.t[0];
  return { ticks: n, hours: secs / 3600, every: drops ? (n - 1) / drops : Infinity, avgDrop: drops ? dropSum / drops : 0, driftMin: dn ? drift / dn * (n - 1) / secs * 60 : 0, net: (tk.p[n - 1] - tk.p[0]) * d };
}

// ---- RSI study: which RSI entry rule (if any) beats random entries for +tp scalps on real ticks
function rsiStudy(tk, m, opt) {
  const d = m.dir, sp = +S.mk[m.k].spread || 0, tp = opt.tp, out = [];
  const tfs = opt.tfs || [60, 300], holds = [1, 3, 5, 0], CAP = 240 * 60, SO = opt.soPts || 96;
  for (const g of tfs) {
    const cs = buildCandles(tk, g), cl = cs.map(c => c.close), r0 = Core.rsi(cl, 14), R = d > 0 ? r0 : r0.map(x => 100 - x);
    const e50 = Core.ema(cl, 50);
    const rules = [
      { name: 'Hooks up from under 20', f: j => R[j - 1] < 20 && R[j] >= 20 },
      { name: 'Hooks up from under 25', f: j => R[j - 1] < 25 && R[j] >= 25 },
      { name: 'Hooks up from under 30', f: j => R[j - 1] < 30 && R[j] >= 30 },
      { name: 'Hooks up from under 30 + green candle', f: j => R[j - 1] < 30 && R[j] >= 30 && (cs[j].close - cs[j].open) * d > 0 },
      { name: 'Under 30 and still falling (buy the dip early)', f: j => R[j] < 30 && R[j] < R[j - 1] },
      { name: `Bounces off your RSI line (${opt.line || 40}): dips to it in an uptrend range, turns up`, f: j => { const L = opt.line || 40; if (!(Math.abs(R[j - 1] - L) <= 3 && R[j] > R[j - 1] && R[j - 2] > R[j - 1])) return false; for (let q = j - 20; q < j - 1; q++) if (!(R[q] >= L - 5)) return false; return true; } },
      { name: 'Crosses above 50', f: j => R[j - 1] < 50 && R[j] >= 50 },
      { name: 'Crosses above 50 + above EMA 50', f: j => R[j - 1] < 50 && R[j] >= 50 && (cl[j] - e50[j]) * d > 0 },
      { name: 'Goes above 70 (strong drift)', f: j => R[j - 1] < 70 && R[j] >= 70 },
      { name: 'Above 70 + above EMA 50', f: j => R[j - 1] < 70 && R[j] >= 70 && (cl[j] - e50[j]) * d > 0 }
    ];
    const sim = (pick, hold) => { // one trade at a time; exits on ticks
      const tr = []; let busyUntil = 0;
      for (let j = 60; j < cs.length - 1; j++) {
        if (!(R[j] >= 0) || cs[j].time + g < busyUntil || !pick(j)) continue;
        const i = cs[j + 1].i0, e = tk.p[i], t0 = tk.t[i], lim = hold ? hold * 60 : CAP; let res = null;
        for (let q = i + 1; q < tk.t.length; q++) {
          const pts = (tk.p[q] - e) * d - sp;
          if (pts >= tp) { res = { pts, secs: tk.t[q] - t0, why: 'tp' }; break; }
          if (pts <= -SO) { res = { pts, secs: tk.t[q] - t0, why: 'so' }; break; }
          if (tk.t[q] - t0 >= lim) { res = { pts, secs: tk.t[q] - t0, why: 'time' }; break; }
        }
        if (!res) break;
        tr.push(res); busyUntil = t0 + res.secs;
      }
      return tr;
    };
    const days = (tk.t[tk.t.length - 1] - tk.t[0]) / 86400;
    const stat = tr => { const n = tr.length, w = tr.filter(x => x.pts > 0).length, avg = n ? tr.reduce((s, x) => s + x.pts, 0) / n : NaN; const ws = tr.filter(x => x.why === 'tp').map(x => x.secs).sort((a, b) => a - b); return { n, perDay: n / days, wr: n ? w / n : NaN, avg, worst: n ? Math.min(...tr.map(x => x.pts)) : NaN, so: tr.filter(x => x.why === 'so').length, med: ws.length ? ws[ws.length >> 1] : NaN }; };
    for (const hold of holds) {
      // random baseline: enter on random candles at a similar rate as the RSI rules
      let st = 12345 + hold * 7 + g; const rnd = () => ((st = (st * 1664525 + 1013904223) >>> 0) / 4294967296);
      const base = []; for (let s2 = 0; s2 < 8; s2++) base.push(stat(sim(() => rnd() < 0.05, hold)));
      const bAvg = base.reduce((s, x) => s + (x.avg || 0), 0) / base.length, bWr = base.reduce((s, x) => s + (x.wr || 0), 0) / base.length;
      for (const rl of rules) { const s3 = stat(sim(rl.f, hold)); out.push(Object.assign({ tf: g, hold, rule: rl.name, bAvg, bWr }, s3)); }
    }
  }
  return { rows: out, days: (tk.t[tk.t.length - 1] - tk.t[0]) / 86400 };
}

// ---- UI
const ScalpUI = {
  init() {
    const c = SC.cfg;
    $('#scMk').innerHTML = MK.map(m => `<option value="${m.k}">${m.label}</option>`).join(''); $('#scMk').value = c.mk;
    const map = { scTp: 'tp', scTrig: 'trig', scLvTf: 'lvTf', scRoom: 'room', scGrade: 'minGrade', scMax: 'maxTrades', scHours: 'hours', scStart: 'startHour', scCool: 'cooldown', scExit: 'exit', scSl: 'slPts', scMin: 'maxMin', scSizing: 'sizing', scLot: 'lot', scPct: 'pct', scBal: 'bal', scLev: 'lev', scSo: 'soPct', scDays: 'days' };
    for (const [id, k] of Object.entries(map)) { const el = $('#' + id); el.value = c[k]; el.onchange = () => { c[k] = el.tagName === 'SELECT' && isNaN(+el.value) ? el.value : +el.value; saveSC(); if (k === 'lvTf') { SC.live = null; this.pollLive(); } this.toggle(); }; }
    $('#scMk').onchange = () => { c.mk = $('#scMk').value; saveSC(); SC.res = null; SC.live = null; $('#scOut').innerHTML = ''; this.renderLive(); };
    $('#scLoss').checked = c.stopAfterLoss; $('#scLoss').onchange = () => { c.stopAfterLoss = $('#scLoss').checked; saveSC(); };
    $$('[data-scs]').forEach(b => { b.checked = c.setups.includes(b.dataset.scs); b.onchange = () => { c.setups = $$('[data-scs]').filter(x => x.checked).map(x => x.dataset.scs); if (!c.setups.length) c.setups = ['dip']; saveSC(); }; });
    $('#scRun').onclick = () => this.runTest();
    $('#scRsi').onclick = () => this.runRsi();
    this.toggle();
    setInterval(() => this.pollLive(), 8000);
    setInterval(() => { if (App.tab === 'scalp') this.loadBot(); }, 60000);
  },
  toggle() { const c = SC.cfg; $('#scSlRow').hidden = c.exit !== 'pts'; $('#scLotRow').hidden = c.sizing !== 'fixed'; $('#scPctRow').hidden = c.sizing === 'fixed'; this.sizeNote(); },
  sizeNote() {
    const c = SC.cfg, m = App.mk.find(x => x.k === c.mk), px = m && m.c.length ? m.c[m.c.length - 1].close : null, sp = S.mk[c.mk];
    let lot = c.sizing === 'fixed' ? c.lot : Math.floor(c.bal * c.pct / 100 / c.tp * 100 + 1e-9) / 100; if (lot < sp.minLot) lot = sp.minLot;
    if (!px) { $('#scSize').textContent = ''; return; }
    const margin = lot * px / c.lev, so = (c.bal - c.soPct / 100 * margin) / (lot * sp.pv);
    $('#scSize').innerHTML = `At ${money(c.bal)}: lot <b>${fmt(lot)}</b> → a win pays <span class="up">${money((c.tp) * lot * sp.pv)}</span>. With no stop, MT5 closes you at ${c.soPct}% margin level, about <b class="dn">${fmt(so, 0)} points</b> against you = <span class="dn">−${money(c.bal - c.soPct / 100 * margin).replace('$', '$')}</span> (most of the account). Margin used ≈ ${money(margin)} at 1:${c.lev}.`;
  },
  async ensureData(m, fromT, label) {
    const prog = (n, t) => { $('#scOut').innerHTML = `<p class="mute">Loading ${esc(m.label)} ticks ${label}… ${n.toLocaleString()} ticks (back to ${tstr(t)})</p>`; };
    const tk = await fetchTicks(m.sym, fromT, prog);
    const c30 = await fetchM30(m.sym);
    return { tk, c30 };
  },
  async runTest() {
    if (SC.busy) return; const c = SC.cfg, m = App.mk.find(x => x.k === c.mk);
    if (!m || !m.sym || D.status !== 'live') return toast('Not connected to Deriv yet.');
    SC.busy = true; $('#scRun').disabled = true;
    try {
      const now = Math.floor(Date.now() / 1000), fromT = now - c.days * 86400;
      const { tk, c30 } = await this.ensureData(m, fromT - 3600, `for the last ${c.days} day(s)`);
      $('#scOut').innerHTML = '<p class="mute">Testing…</p>'; await new Promise(r => setTimeout(r, 30));
      const cache = {}, r = scalpRun(tk, c30, m, c, { cache, from: fromT }), s = summarize(r), f = marketFacts(tk, m.dir);
      // random-entry baseline: same rules, same number of entries per day, random times
      const nSig = r.signals.length, nC = r.cs.length, base = [];
      for (let seed = 1; seed <= 15 && nSig; seed++) {
        let st = seed * 9973; const rnd = () => ((st = (st * 1664525 + 1013904223) >>> 0) / 4294967296), share = nSig / nC;
        const rb = scalpRun(tk, c30, m, c, { cache, from: fromT, pickFn: () => rnd() < share }); base.push(summarize(rb));
      }
      const bw = base.length ? base.reduce((a, x) => a + (x.wr || 0), 0) / base.length : NaN, ba = base.length ? base.reduce((a, x) => a + (x.avg || 0), 0) / base.length : NaN, bb = base.length ? base.reduce((a, x) => a + x.n, 0) / base.length : 0;
      SC.res = { r, s, f, bw, ba, bb, m, from: fromT };
      this.renderTest();
    } catch (e) { $('#scOut').innerHTML = `<div class="stop">Couldn't load: ${esc(e.message)}</div>`; }
    SC.busy = false; $('#scRun').disabled = false;
  },
  renderTest() {
    const { r, s, f, bw, ba, bb, m } = SC.res, c = SC.cfg, sess = r.sess, full = sess.filter(x => x.n >= c.maxTrades && x.l === 0).length;
    const better = s.n >= 30 && isFinite(bw) && s.wr - bw > 0.05 && s.avg > ba;
    const tf = c.trig === 60 ? 'M1' : 'M5';
    $('#scOut').innerHTML = `
      ${f ? `<div class="card"><h3>What ${esc(m.label)} actually did</h3><p class="small">${f.ticks.toLocaleString()} ticks over ${fmt(f.hours, 0)} hours. A drop about every <b>${fmt(f.every, 0)} ticks</b>, average drop <b>${fmt(f.avgDrop, 1)} pts</b>. Between drops it drifts about <b>${fmt(f.driftMin, 2)} pts per minute</b>, so +${c.tp} pts takes roughly <b>${fmt(c.tp / Math.max(1e-6, f.driftMin), 1)} minutes</b> of clean drift. Net over the period: ${f.net >= 0 ? '+' : ''}${fmt(f.net, 1)} pts.</p></div>` : ''}
      <div class="kpis">${[
        ['Trades', `${s.n} (${s.w}W / ${s.n - s.w}L)`], ['Win rate', pct(s.wr)], ['Average', `<span class="${s.avg >= 0 ? 'up' : 'dn'}">${s.avg >= 0 ? '+' : ''}${fmt(s.avg, 2)} pts</span>`], ['Balance', `${money(c.bal)} → <b class="${r.bal >= c.bal ? 'up' : 'dn'}">${r.blown ? 'blown' : money(r.bal)}</b>`],
        ['Stop-outs', `<span class="${s.so ? 'dn' : ''}">${s.so}</span>`], ['Biggest single loss', money(s.worstLoss)], ['Median time to +' + c.tp, isFinite(s.medSecs) ? fmt(s.medSecs / 60, 1) + ' min' : '–'], ['Biggest drop', pct(r.maxDD)]
      ].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div>${v}</div></div>`).join('')}</div>
      <div class="${better ? 'go' : 'stop'}" style="margin-top:10px"><b>Your spots vs random entries:</b> your ${tf} triggers won <b>${pct(s.wr)}</b> (avg ${fmt(s.avg, 2)} pts). The same rules entering at random times won <b>${pct(bw)}</b> (avg ${fmt(ba, 2)} pts, ~${fmt(bb, 0)} trades). ${s.n < 30 ? 'Too few trades to judge yet — test more days.' : better ? 'Your levels are doing better than chance here.' : 'Not clearly better than random entries in this period.'}</div>
      ${this.whyBox(r, c, sess)}
      <div class="card"><h3>${c.hours}-hour sessions</h3><p class="mute small">${sess.length} sessions · ${full} reached ${c.maxTrades} trades with no loss · sessions start ${c.startHour}:00 and ${(c.startHour + c.hours) % 24}:00 your time</p>
      <div class="scroll"><table><tr><th>Session</th><th>Trades</th><th>W / L</th><th>Pts</th><th>P/L</th></tr>${[...sess].reverse().map(x => `<tr><td>${tstr(sessionStart(x.key, c))}</td><td>${x.n}${x.n >= c.maxTrades ? ' ✓' : ''}</td><td>${x.w} / ${x.l}</td><td class="${x.pts >= 0 ? 'up' : 'dn'}">${x.pts >= 0 ? '+' : ''}${fmt(x.pts, 1)}</td><td class="${x.usd >= 0 ? 'up' : 'dn'}">${money(x.usd)}</td></tr>`).join('')}</table></div></div>
      <div class="card"><h3>Trades</h3><div class="scroll"><table><tr><th>Time</th><th>Setup</th><th>Gr</th><th>Lot</th><th>Pts</th><th>Took</th><th>Exit</th><th>Balance</th></tr>${[...r.closed].reverse().slice(0, 150).map(t => `<tr><td>${tstr(t.t0)}</td><td>${esc(t.type.replace(' at level', '').replace(' close', ''))}</td><td>${t.grade}</td><td>${fmt(t.lot)}${t.forced ? '*' : ''}</td><td class="${t.pts > 0 ? 'up' : 'dn'}">${t.pts > 0 ? '+' : ''}${fmt(t.pts, 2)}</td><td>${t.secs < 120 ? t.secs + 's' : fmt(t.secs / 60, 0) + 'm'}</td><td>${t.why}</td><td>${money(t.bal)}</td></tr>`).join('')}</table></div></div>
      ${r.skipped && r.skipped.length ? `<div class="card"><h3>Skipped triggers (newest ${Math.min(60, r.skipped.length)} of ${r.skipped.length})</h3><p class="mute small">Compare these times with your chart. If you see a setup that's in neither list, tell me the time and price.</p><div class="scroll"><table><tr><th>Time</th><th>Setup</th><th>Gr</th><th>Price</th><th>Why skipped</th></tr>${[...r.skipped].reverse().slice(0, 60).map(x => `<tr><td>${tstr(x.t)}</td><td>${esc(x.type.replace(' at level', '').replace(' close', ''))}</td><td>${x.g}</td><td>${fmt(x.price, 2)}</td><td>${esc(x.reason)}</td></tr>`).join('')}</table></div></div>` : ''}
      <p class="mute small">Exits are checked on every tick, spread included. “stop-out” = MT5 closing the trade at ${c.soPct}% margin level (1:${c.lev}). Lots marked * were raised to the minimum lot.</p>`;
  },
  async runRsi() {
    if (SC.busy) return; const c = SC.cfg, m = App.mk.find(x => x.k === c.mk);
    if (!m || !m.sym || D.status !== 'live') return toast('Not connected to Deriv yet.');
    SC.busy = true; $('#scRsi').disabled = true;
    try {
      const fromT = Math.floor(Date.now() / 1000) - c.days * 86400;
      const prog = (n, t) => { $('#scOut').innerHTML = `<p class="mute">Loading ${esc(m.label)} ticks for the RSI study… ${n.toLocaleString()} ticks (back to ${tstr(t)})</p>`; };
      const tk = await fetchTicks(m.sym, fromT, prog);
      $('#scOut').innerHTML = '<p class="mute">Testing 10 RSI rules × 2 timeframes × 4 hold times…</p>'; await new Promise(r => setTimeout(r, 30));
      const res = rsiStudy(tk, m, { tp: c.tp, soPts: 96, line: +$('#scRsiLine').value || 40 }); SC.rsi = res; this.renderRsi(res, m, c);
    } catch (e) { $('#scOut').innerHTML = `<div class="stop">Couldn't run: ${esc(e.message)}</div>`; }
    SC.busy = false; $('#scRsi').disabled = false;
  },
  renderRsi(res, m, c) {
    const holdName = h => h ? h + ' min' : 'no limit';
    const good = res.rows.filter(r => r.n >= 30 && r.avg > 0 && r.avg > r.bAvg + 0.05).sort((a, b) => b.avg - a.avg);
    const best = good[0];
    const tbl = (g, h) => { const rows = res.rows.filter(r => r.tf === g && r.hold === h); const b = rows[0]; return `<h3 style="margin-top:12px">${g === 60 ? 'M1' : 'M5'} RSI · close after ${holdName(h)}</h3><p class="mute small">Random entries: won ${pct(b.bWr)}, avg ${b.bAvg >= 0 ? '+' : ''}${fmt(b.bAvg, 2)} pts</p><div class="scroll"><table><tr><th>Rule</th><th>/day</th><th>Won</th><th>Avg pts</th><th>vs random</th><th>Worst</th></tr>${rows.map(r => `<tr${best && r === best ? ' class="hl"' : ''}><td>${esc(r.rule)}</td><td>${fmt(r.perDay, 1)}</td><td>${pct(r.wr)}</td><td class="${r.avg >= 0 ? 'up' : 'dn'}">${r.avg >= 0 ? '+' : ''}${fmt(r.avg, 2)}</td><td class="${r.avg - r.bAvg >= 0 ? 'up' : 'dn'}">${r.avg - r.bAvg >= 0 ? '+' : ''}${fmt(r.avg - r.bAvg, 2)}</td><td>${fmt(r.worst, 1)}</td></tr>`).join('')}</table></div>`; };
    $('#scOut').innerHTML = `<div class="card"><h3>RSI study · ${esc(m.label)} · last ${fmt(res.days, 1)} days of real ticks</h3>
      <p class="small">Every rule buys${m.dir < 0 ? ' (sells on Boom)' : ''} on the candle close, aims for +${c.tp}, one trade at a time, spread ${fmt(+S.mk[m.k].spread || 0, 2)} included. “No limit” trades stay open until +${c.tp} or a 96-pt drop (about your $100 stop-out at 1 lot).</p>
      ${best ? `<div class="go">Best: <b>${esc(best.rule)}</b> on ${best.tf === 60 ? 'M1' : 'M5'}, close after ${holdName(best.hold)} — ${fmt(best.perDay, 1)} trades/day, won ${pct(best.wr)}, avg +${fmt(best.avg, 2)} pts (${fmt(best.avg - best.bAvg, 2)} better than random).</div>` : '<div class="stop">No RSI rule made money with 30+ trades and beat random entries in this period.</div>'}
      ${[60, 300].map(g => [1, 3, 5, 0].map(h => tbl(g, h)).join('')).join('')}
      <p class="mute small">“vs random” is what matters: if a rule only matches random entries, RSI isn't adding anything. Check again on another week before trusting a winner.</p></div>`;
  },
  whyBox(r, c, sess) {
    const w = r.why || {}, nS = Math.max(1, Math.round((r.cs.length ? (r.cs[r.cs.length - 1].time - (SC.res && SC.res.from || r.cs[0].time)) : 0) / (c.hours * 3600)) || sess.length || 1);
    const per = r.closed.length / nS, lv = LVN[c.lvTf] || 'M30';
    const tips = [];
    if (w.grade > w.found * 0.3) tips.push(`<b>${w.grade}</b> triggers were below grade ${esc(c.minGrade)}. Lower the minimum grade to get more (they win less often — check the table).`);
    if (w.busy > 3) tips.push(`<b>${w.busy}</b> triggers came while a trade was still open. A trade that goes against you with no stop blocks everything after it — try “Close after” 3–5 min.`);
    if (w.found / nS < c.maxTrades) tips.push(`Price only reached your ${lv} levels <b>${fmt(w.found / nS, 1)}</b> times per session. Use <b>Levels from M15 or M5</b> for more levels close to price (smaller levels, more trades).`);
    if (w.room) tips.push(`<b>${w.room}</b> triggers were skipped because a resistance or counter-trendline was less than ${c.room} pts ahead — no room for +${c.tp}. That's your “stop scalping near the line” rule.`);
    if (w.full) tips.push(`${w.full} triggers came after the session already had ${c.maxTrades} trades.`);
    if (w.loss) tips.push(`${w.loss} triggers were skipped by your “stop after a loss” rule.`);
    return `<div class="card"><h3>Why ${fmt(per, 1)} trades per session, not ${c.maxTrades}</h3><p class="small">Triggers found: <b>${w.found}</b> · taken: <b>${r.closed.length + (r.open ? 1 : 0)}</b> · below grade: ${w.grade} · while a trade was open: ${w.busy} · too close to resistance/trendline: ${w.room || 0} · session full: ${w.full}${w.loss ? ' · after a loss: ' + w.loss : ''}${w.cool ? ' · waiting between trades: ' + w.cool : ''}</p>${tips.length ? `<ul class="small">${tips.map(t => `<li>${t}</li>`).join('')}</ul>` : ''}</div>`;
  },
  watch(L, m, c, px) {
    const cx = ctxAt(L.c30, Math.floor(Date.now() / 1000), L.cache); if (!cx) return '';
    const d = m.dir, lv = LVN[c.lvTf] || 'M30', tf = c.trig === 60 ? 'M1' : 'M5';
    const sup = cx.levels.filter(x => (px - x.price) * d > 0).sort((a, b) => Math.abs(px - a.price) - Math.abs(px - b.price)).slice(0, 2);
    const res = cx.levels.filter(x => (x.price - px) * d > 0).sort((a, b) => Math.abs(px - a.price) - Math.abs(px - b.price)).slice(0, 2);
    const nowF = cx.frac(Math.floor(Date.now() / 1000)), tls = cx.lines.filter(T => T.type === (d > 0 ? 'R' : 'S')).map(T => T.at(nowF)).filter(v => (v - px) * d > 0).sort((a, b) => Math.abs(a - px) - Math.abs(b - px)).slice(0, 1);
    const g = (L0, ex) => gradeOf(L0, cx, d, ex, Math.floor(Date.now() / 1000));
    const rows = [
      ...sup.map(x => `<li><b>${d > 0 ? 'Support' : 'Resistance'} ${fmt(x.price, 2)}</b> (${x.touches} wicks, grade ${g(x, 0)}) · ${fmt(Math.abs(px - x.price), 1)} pts ${d > 0 ? 'below' : 'above'}. ${d > 0 ? 'Buy' : 'Sell'} if an ${tf} wick dips in and closes back ${d > 0 ? 'above' : 'below'}.</li>`),
      ...res.map(x => `<li><b>Breakout ${fmt(x.price, 2)}</b> (${x.touches} wicks, grade ${g(x, 0)}) · ${fmt(Math.abs(x.price - px), 1)} pts ${d > 0 ? 'above' : 'below'}. ${d > 0 ? 'Buy' : 'Sell'} on an ${tf} close ${d > 0 ? 'above' : 'below'}.</li>`),
      ...tls.map(v => `<li><b>Counter-trendline ${fmt(v, 2)}</b> · ${fmt(Math.abs(v - px), 1)} pts away. ${d > 0 ? 'Buy' : 'Sell'} on an ${tf} close through it.</li>`)
    ];
    const nowT = Math.floor(Date.now() / 1000), ob = obstacle(cx, px, nowT, d), up = cx.slope * d > 0;
    const roomLine = `<p class="small" style="margin:10px 0 0"><b>M30 trend:</b> ${up ? (d > 0 ? 'rising ✓ (buys favoured)' : 'falling ✓ (sells favoured)') : '<span class="warn">flat / against you</span>'} · ` + (ob ? (ob.dist >= c.room ? `<b class="up">Room to scalp:</b> ${fmt(ob.dist, 1)} pts up to ${ob.what}.` : `<b class="dn">Paused:</b> only ${fmt(ob.dist, 1)} pts to ${ob.what}. Wait for an ${tf} close ${d > 0 ? 'above' : 'below'} it, then scalps resume.`) : '<b class="up">Room to scalp:</b> no level or trendline ahead.') + '</p>';
    return roomLine + `<p class="small" style="margin:10px 0 0"><b>Watching (${lv} levels, grade ${esc(c.minGrade)}+ only):</b></p><ul class="small" style="margin:4px 0 0 18px;padding:0">${rows.join('') || '<li>No levels near price on this timeframe.</li>'}</ul>`;
  },
  botURL() {
    const owner = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : 'klassic242';
    const repo = location.hostname.endsWith('.github.io') ? (location.pathname.split('/').filter(Boolean)[0] || 'crash-boom-lab') : 'crash-boom-lab';
    return `https://raw.githubusercontent.com/${owner}/${repo}/bot-data/bot-report.json?t=${Math.floor(Date.now() / 60000)}`;
  },
  async loadBot() {
    const el = $('#scBot'); if (!el) return;
    try {
      const r = await fetch(this.botURL(), { cache: 'no-store' });
      if (!r.ok) { el.innerHTML = '<h3>24/7 bot</h3><p class="mute small">Not running yet. Once the bot is set up on GitHub (bot-config.json, scalp-bot.js and the workflow), its paper account shows here — it keeps trading your plan while this app is closed.</p>'; return; }
      this.renderBot(await r.json());
    } catch (e) { el.innerHTML = `<h3>24/7 bot</h3><p class="mute small">Couldn't load the bot's report (${esc(e.message)}).</p>`; }
  },
  renderBot(b) {
    const ago = Math.round((Date.now() / 1000 - b.updated) / 60), ret = b.liveBal / b.startBal - 1, p = b.plan;
    const stale = ago > 45 ? `<p class="warn small">Last run ${ago} min ago — GitHub sometimes delays scheduled runs. If this stays over an hour, open Actions on GitHub and check the bot.</p>` : '';
    const sess = (b.sessions || []).slice(-6).reverse().map(x => `<tr><td>${tstr(x.start)}</td><td>${x.n}</td><td>${x.w}/${x.l}</td><td class="${x.pts >= 0 ? 'up' : 'dn'}">${x.pts >= 0 ? '+' : ''}${fmt(x.pts, 1)}</td><td>${money(x.bal)}</td></tr>`).join('');
    const tr = (b.trades || []).slice(-8).reverse().map(t => `<tr><td>${tstr(t.t0)}</td><td>${esc((t.type || '').replace(' at level', '').replace(' close', ''))}</td><td>${t.grade}</td><td>${fmt(t.lot)}</td><td class="${t.pts > 0 ? 'up' : 'dn'}">${t.pts > 0 ? '+' : ''}${fmt(t.pts, 2)}</td><td>${t.why}</td></tr>`).join('');
    const tune = (b.tune || []).slice(-3).reverse().map(t => `<li>${tstr(t.t)} — ${esc(t.msg)}</li>`).join('');
    $('#scBot').innerHTML = `<div class="row sb"><h3>24/7 bot · ${esc(b.market)}</h3><span class="mute small">updated ${ago < 1 ? 'just now' : ago + ' min ago'}</span></div>${stale}
      <div class="kpis">${[['Paper balance', `${money(b.startBal)} → <b class="${ret >= 0 ? 'up' : 'dn'}">${money(b.liveBal)}</b>`], ['Return', `<span class="${ret >= 0 ? 'up' : 'dn'}">${ret >= 0 ? '+' : ''}${pct(ret, 1)}</span>`],
        ['This session', `${b.session.n}/${p.maxTrades} · ${b.session.w}W/${b.session.l}L`], ['Open trade', b.open ? `${esc(b.open.type)} ${b.open.now >= 0 ? '+' : ''}${fmt(b.open.now, 2)} pts` : 'none']].map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div>${v}</div></div>`).join('')}</div>
      <p class="small">Using: ${LVN[p.lvTf] || 'M30'} levels · grade ${esc(p.minGrade)} and up · room ${p.room} · ${p.maxMin ? 'close after ' + p.maxMin + ' min' : 'no time limit'} · +${p.tp} target · ${p.maxTrades} per ${p.hours} h</p>
      ${(b.warnings || []).map(w => `<p class="warn small">${esc(w)}</p>`).join('')}
      ${tune ? `<p class="small" style="margin-bottom:2px"><b>Auto-tune</b></p><ul class="small" style="margin:0 0 0 18px;padding:0">${tune}</ul>` : ''}
      ${sess ? `<div class="scroll"><table><tr><th>Session</th><th>Trades</th><th>W/L</th><th>Pts</th><th>Balance</th></tr>${sess}</table></div>` : ''}
      ${tr ? `<div class="scroll"><table><tr><th>Time</th><th>Setup</th><th>Gr</th><th>Lot</th><th>Pts</th><th>Exit</th></tr>${tr}</table></div>` : '<p class="mute small">No trades yet.</p>'}`;
  },
  // live: current session on real ticks, refreshed every 8 s while this tab is open
  async pollLive() {
    if (App.tab !== 'scalp' || D.status !== 'live' || SC.busy) return;
    const c = SC.cfg, m = App.mk.find(x => x.k === c.mk); if (!m || !m.sym) return;
    const now = Math.floor(Date.now() / 1000), key = sessionKey(now, c), st = sessionStart(key, c);
    try {
      if (!SC.live || SC.live.key !== key || SC.live.mk !== c.mk) {
        $('#scLive').innerHTML = '<p class="mute">Loading this session\'s ticks…</p>';
        const tk = await fetchTicks(m.sym, st - 3 * 3600); SC.live = { key, mk: c.mk, tk, c30: await fetchM30(m.sym), cache: {}, st };
      } else {
        const L = SC.live, lastT = L.tk.t[L.tk.t.length - 1];
        const r = await D.send({ ticks_history: m.sym, style: 'ticks', count: 5000, end: 'latest', start: lastT + 1 });
        const h = r.history || {}; (h.times || []).forEach((t, i) => { if (+t > L.tk.t[L.tk.t.length - 1]) { L.tk.t.push(+t); L.tk.p.push(+h.prices[i]); } });
        if (L.tk.t[L.tk.t.length - 1] - L.c30[L.c30.length - 1].time >= 2 * (L.c30.g || 1800)) { L.c30 = await fetchM30(m.sym); L.cache = {}; }
      }
      this.renderLive();
    } catch (e) { $('#scLive').innerHTML = `<p class="dn">Live: ${esc(e.message)}</p>`; }
  },
  renderLive() {
    const L = SC.live, c = SC.cfg, m = App.mk.find(x => x.k === c.mk); this.sizeNote();
    if (!L || L.mk !== c.mk) { $('#scLive').innerHTML = '<p class="mute">Open this tab while connected to watch the current session.</p>'; return; }
    const r = scalpRun(L.tk, L.c30, m, c, { cache: L.cache, from: L.st }), S0 = r.sess.find(s => s.key === L.key) || { n: 0, w: 0, l: 0, pts: 0, usd: 0 }, o = r.open;
    const px = L.tk.p[L.tk.p.length - 1], left = Math.max(0, c.maxTrades - S0.n), end = sessionStart(L.key + 1, c);
    let box;
    if (o && o.isNew) box = `<div class="go"><div class="big">SCALP ENTRY NOW · ${m.dir > 0 ? 'BUY' : 'SELL'}</div><div class="kv"><span>Setup</span><b>${esc(o.type)} · grade ${o.grade}</b><span>Entry (buy price)</span><b>${fmt(o.entry + (m.dir > 0 ? (+S.mk[c.mk].spread || 0) : 0), 2)}</b><span>Take profit</span><b>${fmt(o.entry + (m.dir > 0 ? (+S.mk[c.mk].spread || 0) : 0) + m.dir * c.tp, 2)} (+${c.tp})</b><span>Lot</span><b>${fmt(o.lot)}</b><span>Stop-out if</span><b class="dn">−${fmt(o.soPts, 0)} pts</b></div></div>`;
    else if (o) box = `<div class="plan"><b>In a scalp since ${hm(o.t0)}</b> · now <span class="${o.now >= 0 ? 'up' : 'dn'}">${o.now >= 0 ? '+' : ''}${fmt(o.now, 2)} pts</span> of +${c.tp}</div>`;
    else if (!left) box = `<div class="stop"><b>Session done: ${c.maxTrades} trades taken.</b> Next session starts ${hm(end)}.</div>`;
    else if (S0.stopped) box = `<div class="stop"><b>Session stopped after a loss</b> (your rule). Next session ${hm(end)}.</div>`;
    else box = `<div class="plan"><b>Waiting for a ${c.trig === 60 ? 'M1' : 'M5'} close at one of your levels.</b> ${left} trade${left === 1 ? '' : 's'} left this session.</div>`;
    $('#scLive').innerHTML = `<div class="row sb"><b>${esc(m.label)}</b><span class="big">${fmt(px, 2)}</span></div>
      <p class="small">This session (${hm(L.st)} – ${hm(end)}): <b>${S0.n}/${c.maxTrades}</b> trades · ${S0.w}W / ${S0.l}L · <span class="${S0.pts >= 0 ? 'up' : 'dn'}">${S0.pts >= 0 ? '+' : ''}${fmt(S0.pts, 1)} pts</span></p>${box}${o ? '' : this.watch(L, m, c, px)}${(() => { const sk = (r.skipped || []).filter(x => x.t >= L.st).slice(-5).reverse(); return sk.length ? `<p class="small" style="margin:10px 0 0"><b>Skipped this session:</b></p><ul class="small" style="margin:4px 0 0 18px;padding:0">${sk.map(x => `<li>${hm(x.t)} ${esc(x.type)} (${x.g}) at ${fmt(x.price, 2)} — ${esc(x.reason)}</li>`).join('')}</ul>` : ''; })()}`;
    if (o && o.isNew) { const k = 'sc:' + c.mk + ':' + o.t0; if (!alerted.has(k)) { alerted.add(k); save('alerted', [...alerted].slice(-300)); const msg = `${m.dir > 0 ? 'BUY' : 'SELL'} ${m.label} scalp · ${o.type} · ${o.grade} · entry ${fmt(o.entry, 2)} → +${c.tp}`; toast(msg); if (S.alerts) { App.beep(); App.notify('KLA scalp: ' + m.label, msg); } } }
  }
};


// ---------- Telegram ----------
async function tg(text) {
  const tok = process.env.TELEGRAM_TOKEN; if (!tok) return false;
  try {
    let id = process.env.TELEGRAM_CHAT_ID, first = false;
    if (!id) {
      const r = await (await fetch(`https://api.telegram.org/bot${tok}/getUpdates`)).json();
      const u = (r.result || []).reverse().find(x => x.message && x.message.chat); if (!u) { log('telegram: send any message to your bot first'); return false; }
      id = String(u.message.chat.id); first = true;
    }
    const r = await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: id, text, disable_web_page_preview: true }) });
    if (first && !tg.told && !tg.skipTip) { tg.told = true; await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: id, text: `Tip: in GitHub → Settings → Secrets → Actions, add TELEGRAM_CHAT_ID = ${id} so alerts keep working after Telegram forgets your last message (24 h).` }) }); }
    return r.ok;
  } catch (e) { log('telegram failed'); return false; }
}

// ---------- state ----------
const readJSON = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
const TUNE_KEYS = ['lvTf', 'minGrade', 'room', 'maxMin', 'setups'];

async function main() {
  const user = readJSON(CFG_PATH, {});
  const plan0 = Object.assign({}, SC.cfg, user.plan || {});
  const mk = MK.find(x => x.k === (user.market || 'C500')) || MK[1];
  Object.assign(S.mk[mk.k], user.marketSpec || {});
  const statePath = path.join(STATE_DIR, 'bot-state.json'), reportPath = path.join(STATE_DIR, 'bot-report.json');
  let st = readJSON(statePath, null);
  if (!st || st.market !== mk.k || (user.resetToken && user.resetToken !== st.resetToken)) {
    st = { v: 1, market: mk.k, started: now(), startBal: plan0.bal, bal: plan0.bal, pending: null, sessions: [], history: [], notified: [], tune: { last: 0, params: null, log: [] }, resetToken: user.resetToken || null };
    log('new paper account', money(st.bal));
  }
  tg.skipTip = !!st.tipSent;
  const plan = Object.assign({}, plan0, user.autoTune === false ? {} : (st.tune.params || {}), { bal: st.bal });
  SC.cfg = plan;

  const syms = await D.connect();
  const sx = syms.find(s => mk.re.test(s.display_name || s.underlying_symbol_name || ''));
  if (!sx) throw new Error(mk.label + ' not offered right now');
  const m = Object.assign({}, mk, { sym: sx.symbol || sx.underlying_symbol });
  const tNow = now(), curKey = sessionKey(tNow, plan);
  if (st.pending == null) st.pending = curKey;
  let from = sessionStart(st.pending, plan);
  if (tNow - from > 4 * 86400) { st.pending = curKey; from = sessionStart(curKey, plan); log('state was stale; restarting from this session'); }

  // ---- 1) paper-trade the open sessions on real ticks
  const tk = await fetchTicks(m.sym, from - 600), c30 = await fetchM30(m.sym);
  log(`${m.label}: ${tk.t.length} ticks since ${tstr(from)}; levels ${LVN[plan.lvTf] || 'M30'}`);
  const r = scalpRun(tk, c30, m, plan, { from });
  const msgs = [], seen = new Set(st.notified);
  for (const t of r.trades) {
    if (t.t0 < st.started) continue;
    const ek = 'e' + t.t0, xk = 'x' + t.t0;
    const buyPx = t.entry + (m.dir > 0 ? (+S.mk[m.k].spread || 0) : 0);
    if (!seen.has(ek)) { seen.add(ek); msgs.push(`${m.dir > 0 ? '🟢 BUY' : '🔴 SELL'} ${m.label} · ${t.type} · grade ${t.grade}\nEntry ${fmt(buyPx)} → TP ${fmt(buyPx + m.dir * plan.tp)} · lot ${fmt(t.lot)}\nSignal at ${hm(t.t0)} (bot checks every ~10 min, so check the price before copying)`); }
    if (!t.open && !seen.has(xk)) { seen.add(xk); msgs.push(`${t.pts > 0 ? '✅' : '❌'} ${m.label} ${t.why}: ${t.pts > 0 ? '+' : ''}${fmt(t.pts)} pts (${money(t.usd)}) in ${t.secs < 120 ? t.secs + 's' : Math.round(t.secs / 60) + ' min'} · paper balance ${money(t.bal)}`); }
  }
  // finalize finished sessions (no open trade inside them)
  const open = r.open;
  for (let key = st.pending; key < curKey; key++) {
    if (open && open.session <= key) break;
    const ts = r.closed.filter(t => t.session === key), sum = ts.reduce((s, t) => s + t.usd, 0), pts = ts.reduce((s, t) => s + t.pts, 0), w = ts.filter(t => t.pts > 0).length;
    st.bal = +(st.bal + sum).toFixed(2); st.pending = key + 1;
    st.sessions.push({ key, start: sessionStart(key, plan), n: ts.length, w, l: ts.length - w, pts: +pts.toFixed(2), usd: +sum.toFixed(2), bal: st.bal });
    st.history.push(...ts.map(t => ({ t0: t.t0, secs: t.secs, type: t.type, grade: t.grade, entry: +t.entry.toFixed(3), lot: t.lot, pts: +t.pts.toFixed(2), usd: +t.usd.toFixed(2), why: t.why, bal: +t.bal.toFixed(2) })));
    if (ts.length || key === curKey - 1) msgs.push(`📊 ${m.label} session ${tstr(sessionStart(key, plan))} done: ${ts.length}/${plan.maxTrades} trades · ${w}W/${ts.length - w}L · ${pts >= 0 ? '+' : ''}${fmt(pts, 1)} pts · ${money(sum)} · balance ${money(st.bal)}`);
  }
  st.history = st.history.slice(-400); st.sessions = st.sessions.slice(-200);

  // ---- 2) auto-tune, at most every 12 hours
  const tuneEvery = (user.tuneEveryHours || 12) * 3600;
  if (user.autoTune !== false && tNow - st.tune.last >= tuneEvery && Date.now() - T0 < 120000) {
    try { const out = await autoTune(m, plan, user, st); if (out) msgs.push(out); } catch (e) { log('tune failed:', e.message); }
  }

  // ---- 3) report for the app + Telegram
  const cur = r.sess.find(s => s.key === curKey) || { n: 0, w: 0, l: 0, pts: 0 };
  const facts = marketFacts(tk, m.dir);
  const warnings = [];
  if (!(+S.mk[m.k].spread > 0)) warnings.push('Spread is 0 in bot-config.json — results look better than real. Set marketSpec.spread to Crash 500\'s ask − bid.');
  if (plan.exit === 'stopout' && !(plan.maxMin > 0)) warnings.push('No stop and no time limit: one drop can take most of the account (MT5 50% stop-out).');
  const report = {
    updated: tNow, market: m.label, dir: m.dir, plan: Object.fromEntries(['tp', 'trig', 'lvTf', 'minGrade', 'room', 'maxMin', 'setups', 'maxTrades', 'hours', 'startHour', 'exit', 'slPts', 'sizing', 'pct', 'lot', 'lev', 'soPct'].map(k => [k, plan[k]])),
    spread: +S.mk[m.k].spread || 0, startBal: st.startBal, bal: st.bal, liveBal: +r.bal.toFixed(2), started: st.started,
    session: { start: sessionStart(curKey, plan), n: cur.n, w: cur.w, l: cur.l, pts: +(cur.pts || 0).toFixed(2) },
    open: open ? { t0: open.t0, type: open.type, grade: open.grade, entry: +open.entry.toFixed(3), lot: open.lot, now: +open.now.toFixed(2), soPts: +open.soPts.toFixed(1) } : null,
    sessions: st.sessions.slice(-40), trades: [...st.history.slice(-80), ...r.closed.filter(t => t.session >= st.pending).map(t => ({ t0: t.t0, secs: t.secs, type: t.type, grade: t.grade, entry: +t.entry.toFixed(3), lot: t.lot, pts: +t.pts.toFixed(2), usd: +t.usd.toFixed(2), why: t.why, bal: +t.bal.toFixed(2), live: true }))].slice(-100),
    tune: st.tune.log.slice(-15), skips: r.why, facts: facts && { every: Math.round(facts.every), avgDrop: +facts.avgDrop.toFixed(2), driftMin: +facts.driftMin.toFixed(3), hours: +facts.hours.toFixed(1) }, warnings
  };
  for (const x of msgs) await tg(x);
  st.notified = [...seen].slice(-600); if (tg.told) st.tipSent = true;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(st));
  fs.writeFileSync(reportPath, JSON.stringify(report));
  log(`done in ${((Date.now() - T0) / 1000).toFixed(1)}s · balance ${money(st.bal)} · session ${cur.n}/${plan.maxTrades} · ${msgs.length} message(s)`);
}

// Tests setting combinations on the last few days of ticks: picks the best on the older 70%,
// and only switches if it also beats the current settings on the newest 30% (data it wasn't picked on).
async function autoTune(m, plan, user, st) {
  const days = user.tuneDays || 4, tNow = now(), from = tNow - days * 86400, split = tNow - Math.round(days * 0.3 * 86400);
  const tk = await fetchTicks(m.sym, from - 600);
  const lvs = [...new Set([900, 1800, 3600, plan.lvTf])], C = {};
  for (const g of lvs) { SC.cfg = Object.assign({}, plan, { lvTf: g }); C[g] = await fetchM30(m.sym); }
  SC.cfg = plan;
  const cut = tk.t.findIndex(t => t >= split), trainTk = { t: tk.t.slice(0, cut), p: tk.p.slice(0, cut) };
  const setupsOpts = [['dip', 'breakout', 'trendline', 'trend'], ['dip', 'breakout', 'trendline'], ['dip', 'breakout'], ['trend']];
  const grid = [];
  for (const lvTf of [900, 1800, 3600]) for (const minGrade of ['B', 'B+', 'A']) for (const room of [0, 3, 5]) for (const maxMin of [0, 3, 5]) for (const setups of setupsOpts) grid.push({ lvTf, minGrade, room, maxMin, setups });
  const caches = {}, run = (p, data, f) => { const cfg = Object.assign({}, plan, p, { bal: st.startBal }); const key = p.lvTf; caches[key] = caches[key] || {}; const r = scalpRun(data, C[p.lvTf], m, cfg, { from: f, cache: caches[key] }); return { pts: r.closed.reduce((s, t) => s + t.pts, 0), n: r.closed.length, so: r.closed.filter(t => t.why === 'stop-out').length, blown: r.blown }; };
  const score = x => x.blown ? -1e9 : x.pts;
  let best = null, tested = 0;
  for (const p of grid) {
    if (Date.now() - T0 > 9 * 60 * 1000) break;
    const tr = run(p, trainTk, from); tested++;
    if (tr.n >= 5 && (!best || score(tr) > score(best.tr))) best = { p, tr };
  }
  st.tune.last = tNow;
  if (!best) { st.tune.log.push({ t: tNow, msg: `Tested ${tested} settings: none took 5+ trades in ${days} days. Kept current settings.` }); return null; }
  const curP = Object.fromEntries(TUNE_KEYS.map(k => [k, plan[k]]));
  const champTest = run(best.p, tk, split), curTest = run(curP, tk, split);
  const same = JSON.stringify(best.p) === JSON.stringify(curP);
  const better = !same && score(champTest) > score(curTest) && champTest.pts > 0 && best.tr.pts > 0 && champTest.n >= 3;
  const desc = p => `${LVN[p.lvTf]} levels · grade ${p.minGrade} and up · room ${p.room} · ${p.maxMin ? 'close after ' + p.maxMin + ' min' : 'no time limit'} · ${p.setups.join('/')}`;
  const entry = { t: tNow, tested, best: desc(best.p), trainPts: +best.tr.pts.toFixed(1), testPts: +champTest.pts.toFixed(1), curTestPts: +curTest.pts.toFixed(1), switched: better };
  entry.msg = better ? `Switched to: ${desc(best.p)}. On the newest ${Math.round(days * 0.3 * 24)} h it made ${fmt(champTest.pts, 1)} pts vs ${fmt(curTest.pts, 1)} with the old settings.`
    : same ? `Current settings are still the best of ${tested} tested (${fmt(curTest.pts, 1)} pts on the newest ${Math.round(days * 0.3 * 24)} h).`
      : champTest.pts > curTest.pts ? `Best on older data: ${desc(best.p)}. On the newest data it lost less than the current settings (${fmt(champTest.pts, 1)} vs ${fmt(curTest.pts, 1)} pts) but still lost, so no switch. Nothing tested is making money right now.`
        : `Best on older data: ${desc(best.p)} (${fmt(best.tr.pts, 1)} pts) but it didn't beat current settings on the newest data (${fmt(champTest.pts, 1)} vs ${fmt(curTest.pts, 1)}). Kept current.`;
  st.tune.log.push(entry); st.tune.log = st.tune.log.slice(-30);
  if (better) st.tune.params = best.p;
  log('tune:', entry.msg);
  return better ? `🧠 Auto-tune: ${entry.msg}` : null;
}

main().then(() => { D.close(); process.exit(0); }).catch(e => { log('error:', e.message); D.close(); process.exit(1); });
