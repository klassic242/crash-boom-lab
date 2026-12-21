/* Crash & Boom Lab — analytics core.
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
      if (j === start || j % step === 0) { const mc = opt.cache && opt.cache[j]; if (mc) ({ a, levels, lines } = mc); else { a = typicalAtr(c, j + 1); levels = horizontalLevels(c, { to: j + 1, atr: a, tol: opt.tol, minTouches: opt.minTouches }); lines = trendLines(c, { to: j + 1, atr: a, tol: opt.tol, minTouches: opt.minTouches }); if (opt.cache) opt.cache[j] = { a, levels, lines }; } }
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
