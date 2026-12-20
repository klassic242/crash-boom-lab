/* Crash & Boom Lab — tick-level research engine.
   Pure statistics on real tick arrays. Nothing here invents data or confidence:
   every model is trained on the earlier part of the data and scored only on the
   later part, against a historical-frequency baseline, with block standard errors
   (neighbouring ticks overlap, so plain errors would overstate certainty). */
(function (root) {
  'use strict';
  const C = root.Core || (typeof require !== 'undefined' ? require('./core.js') : null);
  const { median, wilson, chiSqP, detectSpikes } = C;

  // ---------- basics ----------
  function moments(a) {
    const n = a.length; if (n < 3) return { n };
    let m = 0; for (const x of a) m += x; m /= n;
    let m2 = 0, m3 = 0, m4 = 0; for (const x of a) { const d = x - m, d2 = d * d; m2 += d2; m3 += d2 * d; m4 += d2 * d2; }
    m2 /= n; m3 /= n; m4 /= n;
    const sd = Math.sqrt(m2 * n / (n - 1));
    return { n, mean: m, median: median(a), variance: sd * sd, sd, skew: m2 ? m3 / Math.pow(m2, 1.5) : 0, kurtosis: m2 ? m4 / (m2 * m2) - 3 : 0, min: a.reduce((x, y) => y < x ? y : x, Infinity), max: a.reduce((x, y) => y > x ? y : x, -Infinity) };
  }
  function normCdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; }
  const twoSidedP = z => 2 * (1 - normCdf(Math.abs(z)));

  // ---------- A. randomness ----------
  function acf(x, maxLag) {
    const n = x.length; let m = 0; for (const v of x) m += v; m /= n;
    let c0 = 0; for (const v of x) c0 += (v - m) ** 2;
    const r = [];
    for (let k = 1; k <= maxLag; k++) { let s = 0; for (let i = k; i < n; i++) s += (x[i] - m) * (x[i - k] - m); r.push(c0 ? s / c0 : 0); }
    return { r, band: 1.96 / Math.sqrt(n) };
  }
  // partial autocorrelation by Durbin–Levinson
  function pacf(r) {
    const p = [], phi = [];
    for (let k = 1; k <= r.length; k++) {
      let num = r[k - 1], den = 1;
      for (let j = 1; j < k; j++) { num -= phi[k - 2][j - 1] * r[k - j - 1]; den -= phi[k - 2][j - 1] * r[j - 1]; }
      const a = den ? num / den : 0, row = [];
      for (let j = 1; j < k; j++) row.push(phi[k - 2][j - 1] - a * phi[k - 2][k - j - 1]);
      row.push(a); phi.push(row); p.push(a);
    }
    return p;
  }
  function ljungBox(r, n, h) { let q = 0; for (let k = 1; k <= h; k++) q += r[k - 1] ** 2 / (n - k); q *= n * (n + 2); return { Q: q, df: h, p: chiSqP(q, h) }; }
  function signs(diffs) { const s = []; for (const d of diffs) if (d !== 0) s.push(d > 0 ? 1 : -1); return s; }
  function runsTest(s) {
    let n1 = 0, n2 = 0, runs = 1; for (let i = 0; i < s.length; i++) { if (s[i] > 0) n1++; else n2++; if (i && s[i] !== s[i - 1]) runs++; }
    const n = n1 + n2, mu = 2 * n1 * n2 / n + 1, v = (mu - 1) * (mu - 2) / (n - 1), z = (runs - mu) / Math.sqrt(v);
    return { runs, expected: mu, z, p: twoSidedP(z), n1, n2 };
  }
  // P(next up | last k signs) for every pattern, with a chi-square test of independence
  function conditional(s, k) {
    const cnt = {};
    for (let i = k; i < s.length; i++) { const key = s.slice(i - k, i).map(v => v > 0 ? 'U' : 'D').join(''); const c = cnt[key] ||= [0, 0]; c[s[i] > 0 ? 0 : 1]++; }
    let U = 0, N = 0; for (const c of Object.values(cnt)) { U += c[0]; N += c[0] + c[1]; }
    const pu = U / N; let chi = 0;
    const rows = Object.entries(cnt).sort().map(([key, [u, d]]) => { const n = u + d, eu = n * pu, ed = n * (1 - pu); chi += (u - eu) ** 2 / eu + (d - ed) ** 2 / ed; return Object.assign(wilson(u, n), { pattern: key }); });
    return { k, overallUp: pu, rows, chi, df: rows.length - 1, p: chiSqP(chi, rows.length - 1) };
  }

  // ---------- B. distributions ----------
  function ksP(D, n) { const l = (Math.sqrt(n) + 0.12 + 0.11 / Math.sqrt(n)) * D; let s = 0; for (let k = 1; k < 100; k++) s += 2 * (k % 2 ? 1 : -1) * Math.exp(-2 * k * k * l * l); return Math.min(1, Math.max(0, s)); }
  function ksStat(sorted, cdf) { const n = sorted.length; let D = 0; for (let i = 0; i < n; i++) { const F = cdf(sorted[i]); D = Math.max(D, Math.abs(F - i / n), Math.abs((i + 1) / n - F)); } return D; }
  function fitContinuous(x) {
    const s = [...x].sort((a, b) => a - b), n = s.length, m = moments(x), med = median(s);
    let b = 0; for (const v of x) b += Math.abs(v - med); b /= n;
    const lo = s[0], hi = s[n - 1], ln = Math.log;
    const models = [
      { name: 'Normal', params: `mean ${m.mean.toPrecision(4)}, sd ${m.sd.toPrecision(4)}`, k: 2, ll: -n / 2 * ln(2 * Math.PI * m.variance) - n / 2, cdf: v => normCdf((v - m.mean) / m.sd) },
      { name: 'Laplace', params: `centre ${med.toPrecision(4)}, scale ${b.toPrecision(4)}`, k: 2, ll: -n * ln(2 * b) - n, cdf: v => v < med ? 0.5 * Math.exp((v - med) / b) : 1 - 0.5 * Math.exp(-(v - med) / b) },
      { name: 'Uniform', params: `${lo.toPrecision(4)} to ${hi.toPrecision(4)}`, k: 2, ll: hi > lo ? -n * ln(hi - lo) : -Infinity, cdf: v => hi > lo ? Math.min(1, Math.max(0, (v - lo) / (hi - lo))) : 0 }
    ];
    const step = Math.max(1, Math.floor(n / 20000)), sub = s.filter((_, i) => i % step === 0);
    for (const M of models) { M.aic = 2 * M.k - 2 * M.ll; M.ks = ksStat(sub, M.cdf); M.ksP = ksP(M.ks, sub.length); delete M.cdf; }
    models.sort((a, b) => a.aic - b.aic);
    return { moments: m, models, best: models[0].name, distinctValues: new Set(s.slice(0, 50000)).size };
  }
  function lgamma(x) { const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5]; let y = x, t = x + 5.5; t -= (x + 0.5) * Math.log(t); let s = 1.000000000190015; for (const k of c) s += k / ++y; return -t + Math.log(2.5066282746310005 * s / x); }
  // intervals between spikes: geometric (memoryless) vs negative binomial (clumpy)
  function fitIntervals(iv) {
    const n = iv.length, m = moments(iv); if (n < 20) return { n, insufficient: true };
    const p = 1 / m.mean; let llG = 0; for (const k of iv) llG += Math.log(p) + (k - 1) * Math.log(1 - p);
    const models = [{ name: 'Geometric (no memory)', params: `p = ${p.toPrecision(4)} per tick`, k: 1, ll: llG }];
    const mu = m.mean - 1, v = m.variance;
    if (v > mu) { const r = mu * mu / (v - mu), q = r / (r + mu); let ll = 0; for (const k of iv) { const y = k - 1; ll += lgamma(y + r) - lgamma(r) - lgamma(y + 1) + r * Math.log(q) + y * Math.log(1 - q); } models.push({ name: 'Negative binomial', params: `r = ${r.toPrecision(3)}`, k: 2, ll }); }
    for (const M of models) M.aic = 2 * M.k - 2 * M.ll;
    models.sort((a, b) => a.aic - b.aic);
    return { n, moments: m, dispersion: v / (m.mean * m.mean), models, best: models[0].name, note: 'A geometric fit with dispersion near 1 means each tick has the same spike chance: nothing builds up.' };
  }
  // spike counts per window vs Poisson
  function poissonCounts(spikeIdx, nTicks, W) {
    const bins = Math.floor(nTicks / W); if (bins < 20) return null;
    const c = new Array(bins).fill(0); for (const i of spikeIdx) { const b = Math.floor(i / W); if (b < bins) c[b]++; }
    const m = c.reduce((a, b) => a + b, 0) / bins, v = c.reduce((a, b) => a + (b - m) ** 2, 0) / (bins - 1), D = v / m;
    const chi = (bins - 1) * D; // index-of-dispersion test
    return { window: W, windows: bins, mean: m, variance: v, dispersion: D, p: Math.min(1, 2 * Math.min(chiSqP(chi, bins - 1), 1 - chiSqP(chi, bins - 1))) };
  }

  // ---------- D. movement ----------
  function streaks(s) {
    const len = { U: [], D: [] }; let cur = s[0], L = 1;
    for (let i = 1; i < s.length; i++) { if (s[i] === cur) L++; else { len[cur > 0 ? 'U' : 'D'].push(L); cur = s[i]; L = 1; } }
    const out = {};
    for (const dir of ['U', 'D']) {
      const a = len[dir]; if (a.length < 30) continue;
      const pStop = 1 / (a.reduce((x, y) => x + y, 0) / a.length); // geometric MLE
      const maxB = 8, obs = new Array(maxB).fill(0); for (const v of a) obs[Math.min(v, maxB) - 1]++;
      let chi = 0, used = 0; for (let b = 1; b <= maxB; b++) { const pr = b < maxB ? pStop * (1 - pStop) ** (b - 1) : (1 - pStop) ** (maxB - 1), e = pr * a.length; if (e > 5) { chi += (obs[b - 1] - e) ** 2 / e; used++; } }
      out[dir] = { runs: a.length, mean: a.reduce((x, y) => x + y, 0) / a.length, longest: a.reduce((x, y) => y > x ? y : x, 0), counts: obs, chi, p: chiSqP(chi, Math.max(1, used - 2)) };
    }
    return out;
  }
  function welch(a, b) { const A = moments(a), B = moments(b); const se = Math.sqrt(A.variance / A.n + B.variance / B.n); const z = (A.mean - B.mean) / se; return { z, p: twoSidedP(z) }; }
  function ks2(a, b) {
    const x = [...a].sort((p, q) => p - q), y = [...b].sort((p, q) => p - q); let i = 0, j = 0, D = 0;
    while (i < x.length && j < y.length) { if (x[i] <= y[j]) i++; else j++; D = Math.max(D, Math.abs(i / x.length - j / y.length)); }
    const ne = x.length * y.length / (x.length + y.length); return { D, p: ksP(D, ne) };
  }
  function structural(x) {
    const h = Math.floor(x.length / 2), a = x.slice(0, h), b = x.slice(h), step = Math.max(1, Math.floor(h / 20000));
    const sa = a.filter((_, i) => i % step === 0), sb = b.filter((_, i) => i % step === 0);
    const A = moments(a), B = moments(b);
    return { first: A, second: B, meanShift: welch(a, b), volRatio: B.sd / A.sd, distShift: ks2(sa, sb) };
  }

  // ---------- E. digits ----------
  function digits(prices) {
    let dec = 0; for (let i = 0; i < Math.min(prices.length, 2000); i++) { const t = String(prices[i]).split('.')[1]; if (t) dec = Math.max(dec, t.length); }
    dec = Math.min(dec, 6);
    const last = new Array(10).fill(0), two = new Array(100).fill(0); let rep = 0;
    let prev = -1;
    for (const p of prices) { const s = p.toFixed(dec), d = +s[s.length - 1], dd = +s.slice(-2).replace('.', ''); last[d]++; if (!isNaN(dd)) two[dd % 100]++; if (d === prev) rep++; prev = d; }
    const n = prices.length, e1 = n / 10, e2 = n / 100;
    const chi1 = last.reduce((a, o) => a + (o - e1) ** 2 / e1, 0), chi2 = two.reduce((a, o) => a + (o - e2) ** 2 / e2, 0);
    return { decimals: dec, n, last, lastP: chiSqP(chi1, 9), twoP: chiSqP(chi2, 99), repeatRate: rep / (n - 1), repeatExpected: 0.1, repeatP: twoSidedP((rep / (n - 1) - 0.1) / Math.sqrt(0.09 / (n - 1))) };
  }

  // ---------- models with walk-forward validation ----------
  // Features at tick i use only ticks <= i. Targets use ticks i+1..i+H.
  function buildFeatures(P, spikeSet) {
    const n = P.length, d = new Float64Array(n); for (let i = 1; i < n; i++) d[i] = P[i] - P[i - 1];
    const absMed = median(Array.from(d.subarray(1, Math.min(n, 100001))).map(Math.abs)) || 1e-9;
    const age = new Int32Array(n); let last = -1; for (let i = 0; i < n; i++) { if (spikeSet.has(i)) last = i; age[i] = last < 0 ? 100000 : i - last; }
    const vol = new Float64Array(n); let s = 0; for (let i = 1; i < n; i++) { s += Math.abs(d[i]); if (i > 20) s -= Math.abs(d[i - 20]); vol[i] = s / Math.min(i, 20) / absMed; }
    return { d, age, vol, absMed };
  }
  function featVec(F, i) {
    const v = [1]; for (let k = 0; k < 5; k++) v.push(Math.sign(F.d[i - k])); for (let k = 0; k < 3; k++) v.push(Math.max(-5, Math.min(5, F.d[i - k] / F.absMed)) / 5);
    v.push(Math.log1p(Math.min(F.age[i], 5000)) / 8.5, Math.min(F.vol[i], 10) / 10); return v;
  }
  function logistic(X, y, epochs = 3, lr = 0.05) {
    const w = new Array(X[0].length).fill(0);
    for (let e = 0; e < epochs; e++) for (let i = 0; i < X.length; i++) { const x = X[i]; let z = 0; for (let j = 0; j < w.length; j++) z += w[j] * x[j]; const p = 1 / (1 + Math.exp(-z)), g = p - y[i]; for (let j = 0; j < w.length; j++) w[j] -= lr * g * x[j] / Math.sqrt(1 + e); }
    return x => { let z = 0; for (let j = 0; j < w.length; j++) z += w[j] * x[j]; return 1 / (1 + Math.exp(-z)); };
  }
  // per-sample losses → mean, block standard error, comparison vs baseline
  function scoreModel(pred, y, base, block) {
    const n = y.length, eps = 1e-6; let ll = 0, br = 0, acc = 0; const diff = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const p = Math.min(1 - eps, Math.max(eps, pred[i])), b = Math.min(1 - eps, Math.max(eps, base[i]));
      const l = -(y[i] ? Math.log(p) : Math.log(1 - p)), lb = -(y[i] ? Math.log(b) : Math.log(1 - b));
      ll += l; br += (p - y[i]) ** 2; acc += (p >= 0.5) === !!y[i]; diff[i] = lb - l;
    }
    const nb = Math.floor(n / block), bm = []; for (let b = 0; b < nb; b++) { let s = 0; for (let i = b * block; i < (b + 1) * block; i++) s += diff[i]; bm.push(s / block); }
    const m = bm.reduce((a, b) => a + b, 0) / nb, se = Math.sqrt(bm.reduce((a, b) => a + (b - m) ** 2, 0) / (nb - 1) / nb), z = m / se;
    // calibration: 10 bins of predicted probability
    const cal = Array.from({ length: 10 }, () => [0, 0, 0]); for (let i = 0; i < n; i++) { const k = Math.min(9, Math.floor(pred[i] * 10)); cal[k][0]++; cal[k][1] += pred[i]; cal[k][2] += y[i]; }
    return { n, logLoss: ll / n, brier: br / n, accuracy: acc / n, gainPerTick: m, gainZ: z, p: twoSidedP(z), beatsBaseline: m > 0 && z > 2.58, calibration: cal.filter(c => c[0]).map(([c, s, h]) => ({ n: c, predicted: s / c, actual: h / c })) };
  }
  // Direction over the next H ticks (sum of moves > 0) — models compared out of sample.
  function directionModels(P, kind, H = 1, opt = {}) {
    const sp = kind ? detectSpikes(P, kind, opt.mult ?? 12).idx : [], F = buildFeatures(P, new Set(sp));
    const n = P.length, start = 30, end = n - H, split = Math.floor(start + (end - start) * (opt.trainFrac ?? 0.7));
    const target = i => (P[i + H] - P[i]) > 0 ? 1 : 0;
    const sg = i => (F.d[i] > 0 ? 'U' : F.d[i] < 0 ? 'D' : '0');
    let up = 0, tot = 0; const mk = [{}, {}, {}];
    const X = [], Y = [], step = Math.max(1, Math.floor((split - start) / 150000));
    for (let i = start; i < split; i++) {
      const y = target(i); up += y; tot++;
      for (let k = 1; k <= 3; k++) { let key = ''; for (let j = k - 1; j >= 0; j--) key += sg(i - j); const c = mk[k - 1][key] ||= [0, 0]; c[0] += y; c[1]++; }
      if ((i - start) % step === 0) { X.push(featVec(F, i)); Y.push(y); }
    }
    const pBase = up / tot, lr = logistic(X, Y);
    const yT = [], preds = { 'Coin flip (50%)': [], 'Historical frequency': [], 'Markov order 1': [], 'Markov order 2': [], 'Markov order 3': [], 'Logistic regression': [] };
    for (let i = split; i < end; i++) {
      yT.push(target(i)); preds['Coin flip (50%)'].push(0.5); preds['Historical frequency'].push(pBase);
      for (let k = 1; k <= 3; k++) { let key = ''; for (let j = k - 1; j >= 0; j--) key += sg(i - j); const c = mk[k - 1][key] || [0, 0]; preds['Markov order ' + k].push((c[0] + pBase * 20) / (c[1] + 20)); }
      preds['Logistic regression'].push(lr(featVec(F, i)));
    }
    const block = Math.max(50, H * 5), base = preds['Historical frequency'];
    const models = Object.entries(preds).map(([name, p]) => Object.assign({ name }, scoreModel(p, yT, base, block)));
    // live estimate at the latest tick
    const i = n - 1, now = {};
    now['Historical frequency'] = pBase; for (let k = 1; k <= 3; k++) { let key = ''; for (let j = k - 1; j >= 0; j--) key += sg(i - j); const c = mk[k - 1][key] || [0, 0]; now['Markov order ' + k] = (c[0] + pBase * 20) / (c[1] + 20); } now['Logistic regression'] = lr(featVec(F, i));
    return { H, trainTicks: split - start, testTicks: end - split, baseUp: pBase, models, now, best: models.filter(m => m.beatsBaseline).sort((a, b) => b.gainPerTick - a.gainPerTick)[0] || null };
  }
  // Spike within the next H ticks — constant hazard vs age-based renewal vs logistic.
  function spikeModels(P, kind, H = 10, opt = {}) {
    const sp = detectSpikes(P, kind, opt.mult ?? 12).idx, S = new Set(sp), F = buildFeatures(P, S);
    const n = P.length, pre = new Int32Array(n + 1); for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + (S.has(i) ? 1 : 0);
    const target = i => (pre[Math.min(n, i + H + 1)] - pre[i + 1]) > 0 ? 1 : 0;
    const start = Math.max(30, sp[0] || 30), end = n - H, split = Math.floor(start + (end - start) * (opt.trainFrac ?? 0.7));
    if (sp.length < 30 || split - start < 5000) return { insufficient: true, spikes: sp.length };
    const buckets = [0, 10, 25, 50, 100, 200, 400, 800, 1600, 1e9], bk = a => { let b = 0; while (a >= buckets[b + 1]) b++; return b; };
    const ageCnt = buckets.map(() => [0, 0]); let hit = 0, tot = 0; const X = [], Y = [], step = Math.max(1, Math.floor((split - start) / 150000));
    let spTrain = 0; for (const i of sp) if (i >= start && i < split) spTrain++;
    for (let i = start; i < split; i++) { const y = target(i); hit += y; tot++; const c = ageCnt[bk(F.age[i])]; c[0] += y; c[1]++; if ((i - start) % step === 0) { X.push(featVec(F, i)); Y.push(y); } }
    const pBase = hit / tot, rate = spTrain / (split - start), pMemoryless = 1 - (1 - rate) ** H, lr = logistic(X, Y);
    const yT = [], preds = { 'Historical frequency': [], 'Constant hazard (Poisson)': [], 'Age-based (renewal)': [], 'Logistic regression': [] };
    for (let i = split; i < end; i++) {
      yT.push(target(i)); preds['Historical frequency'].push(pBase); preds['Constant hazard (Poisson)'].push(pMemoryless);
      const c = ageCnt[bk(F.age[i])]; preds['Age-based (renewal)'].push((c[0] + pBase * 50) / (c[1] + 50)); preds['Logistic regression'].push(lr(featVec(F, i)));
    }
    const base = preds['Historical frequency'], models = Object.entries(preds).map(([name, p]) => Object.assign({ name }, scoreModel(p, yT, base, Math.max(100, H * 5))));
    const i = n - 1, c = ageCnt[bk(F.age[i])];
    const now = { 'Historical frequency': pBase, 'Constant hazard (Poisson)': pMemoryless, 'Age-based (renewal)': (c[0] + pBase * 50) / (c[1] + 50), 'Logistic regression': lr(featVec(F, i)) };
    let actual = 0, cnt = 0; for (let j = split; j < end; j++) { actual += yT[j - split]; cnt++; }
    return { H, spikes: sp.length, ageNow: F.age[i], trainTicks: split - start, testTicks: end - split, testFrequency: wilson(actual, cnt), models, now, best: models.filter(m => m.beatsBaseline).sort((a, b) => b.gainPerTick - a.gainPerTick)[0] || null };
  }
  // Where price may be after H ticks: empirical quantiles of the H-tick change.
  function rangeAhead(P, H) {
    const ch = []; const step = Math.max(1, Math.floor(P.length / 200000));
    for (let i = 0; i + H < P.length; i += step) ch.push(P[i + H] - P[i]);
    ch.sort((a, b) => a - b); const q = f => ch[Math.floor(f * (ch.length - 1))];
    return { H, n: ch.length, q05: q(0.05), q25: q(0.25), q50: q(0.5), q75: q(0.75), q95: q(0.95), pUp: ch.filter(v => v > 0).length / ch.length };
  }

  // ---------- cycles & patterns ----------
  // Calm drift and spike rate by UTC hour and by weekday, tested against "same everywhere".
  function timeBuckets(P, T, kind, by) {
    const sp = kind ? new Set(detectSpikes(P, kind, 12).idx) : new Set(), K = by === 'hour' ? 24 : 7;
    const ticks = new Array(K).fill(0), spikes = new Array(K).fill(0), dsum = new Array(K).fill(0), dsq = new Array(K).fill(0), dn = new Array(K).fill(0);
    for (let i = 1; i < P.length; i++) {
      const d = new Date(T[i] * 1000), b = by === 'hour' ? d.getUTCHours() : d.getUTCDay();
      ticks[b]++; if (sp.has(i)) spikes[b]++; else { const v = P[i] - P[i - 1]; dsum[b] += v; dsq[b] += v * v; dn[b]++; }
    }
    const totT = ticks.reduce((a, b) => a + b, 0), totS = spikes.reduce((a, b) => a + b, 0), rate = totS / totT;
    let chi = 0, used = 0; for (let b = 0; b < K; b++) { const e = ticks[b] * rate; if (e >= 5) { chi += (spikes[b] - e) ** 2 / e; used++; } }
    const allMean = dsum.reduce((a, b) => a + b, 0) / dn.reduce((a, b) => a + b, 0);
    const rows = ticks.map((t, b) => { const m = dn[b] ? dsum[b] / dn[b] : NaN, sd = dn[b] > 1 ? Math.sqrt(dsq[b] / dn[b] - m * m) : NaN; return { bucket: b, ticks: t, spikeRate: t ? spikes[b] / t : NaN, drift: m, driftZ: dn[b] > 30 ? (m - allMean) / (sd / Math.sqrt(dn[b])) : NaN }; });
    const maxZ = Math.max(...rows.map(r => Math.abs(r.driftZ)).filter(isFinite));
    return { by, rows, spikeP: used > 1 ? chiSqP(chi, used - 1) : NaN, driftP: isFinite(maxZ) ? Math.min(1, twoSidedP(maxZ) * K) : NaN, covered: rows.filter(r => r.ticks > 0).length };
  }
  // Repeating rhythm: spikes per minute, autocorrelation at 1..120 minute lags.
  function rhythm(P, T, kind) {
    const sp = detectSpikes(P, kind, 12).idx; if (sp.length < 50) return null;
    const t0 = Math.floor(T[0] / 60), t1 = Math.floor(T[T.length - 1] / 60), n = t1 - t0 + 1; if (n < 600) return null;
    const c = new Float64Array(n); for (const i of sp) c[Math.floor(T[i] / 60) - t0]++;
    const A = acf(Array.from(c), Math.min(120, Math.floor(n / 5))), lb = ljungBox(A.r, n, A.r.length);
    const top = A.r.map((v, k) => ({ lag: k + 1, r: v })).sort((x, y) => Math.abs(y.r) - Math.abs(x.r)).slice(0, 3);
    return { minutes: n, band: A.band, ljungBox: lb, top };
  }
  // "Can you feel the drift?" — does a strong calm drift in the last W ticks mean more drift
  // (and fewer spikes) in the next W ticks? Spikes excluded from the drift measure.
  function driftPersistence(P, kind, W = 100) {
    const sp = new Set(detectSpikes(P, kind, 12).idx), past = [], futD = [], futS = [];
    const calm = (a, b) => { let s = 0; for (let i = a + 1; i <= b; i++) if (!sp.has(i)) s += P[i] - P[i - 1]; return s; };
    for (let i = W; i + W < P.length; i += W) { past.push(calm(i - W, i)); futD.push(calm(i, i + W)); let s = 0; for (let k = i + 1; k <= i + W; k++) if (sp.has(k)) { s = 1; break; } futS.push(s); }
    if (past.length < 90) return null;
    const sorted = [...past].sort((a, b) => a - b), q1 = sorted[Math.floor(sorted.length / 3)], q2 = sorted[Math.floor(2 * sorted.length / 3)];
    const grp = [[], [], []]; past.forEach((v, i) => grp[v < q1 ? 0 : v < q2 ? 1 : 2].push(i));
    const sum = g => { const d = g.map(i => futD[i]), m = moments(d); return { n: g.length, nextDrift: m.mean, se: m.sd / Math.sqrt(g.length), spikeChance: wilson(g.filter(i => futS[i]).length, g.length) }; };
    const lo = sum(grp[0]), mid = sum(grp[1]), hi = sum(grp[2]), z = (hi.nextDrift - lo.nextDrift) / Math.sqrt(hi.se ** 2 + lo.se ** 2);
    return { W, windows: past.length, slow: lo, normal: mid, fast: hi, z, p: twoSidedP(z) };
  }
  // Candle-sequence pattern finder: every 3-candle up/down shape (U/D) and what the next candle did.
  function candleSequences(c, len = 3) {
    const cnt = {}; let U = 0, N = 0;
    for (let i = len; i < c.length - 1; i++) {
      let key = ''; for (let k = len; k >= 1; k--) key += c[i - k + 1].close >= c[i - k + 1].open ? 'U' : 'D';
      const nx = c[i + 1], up = nx.close >= nx.open ? 1 : 0, ret = nx.close - nx.open, x = cnt[key] ||= { u: 0, n: 0, s: 0 };
      x.u += up; x.n++; x.s += ret; U += up; N++;
    }
    const base = U / N, K = Object.keys(cnt).length;
    const rows = Object.entries(cnt).sort().map(([k, x]) => { const w = wilson(x.u, x.n), z = (w.p - base) / Math.sqrt(base * (1 - base) / x.n); return Object.assign(w, { pattern: k, avgNext: x.s / x.n, z, p: Math.min(1, twoSidedP(z) * K) }); });
    return { len, candles: c.length, baseUp: base, rows, any: rows.some(r => r.p < 0.01 && r.n >= 30) };
  }

  // ---------- full report ----------
  function fullReport(P, T, kind, opt = {}) {
    const n = P.length, out = { n, from: T ? T[0] : null, to: T ? T[n - 1] : null, kind };
    const diffs = []; for (let i = 1; i < n; i++) diffs.push(P[i] - P[i - 1]);
    const sp = kind ? detectSpikes(P, kind, opt.mult ?? 12) : { idx: [] }, S = new Set(sp.idx);
    const calm = diffs.filter((_, i) => !S.has(i + 1));
    out.ticks = { intervals: T ? moments(T.slice(1).map((t, i) => t - T[i]).slice(0, 200000)) : null };
    const lag = 20, A = acf(calm.slice(-300000), lag);
    out.randomness = { acf: A.r, band: A.band, pacf: pacf(A.r), ljungBox: ljungBox(A.r, Math.min(calm.length, 300000), lag) };
    const s = signs(calm); out.randomness.runs = runsTest(s); out.randomness.cond = [1, 2, 3].map(k => conditional(s, k));
    const absA = acf(calm.slice(-300000).map(Math.abs), 10); out.volClustering = { acf: absA.r, band: absA.band, ljungBox: ljungBox(absA.r, Math.min(calm.length, 300000), 10) };
    out.distribution = fitContinuous(calm.slice(-200000));
    if (kind) {
      const iv = []; for (let i = 1; i < sp.idx.length; i++) iv.push(sp.idx[i] - sp.idx[i - 1]);
      out.intervals = fitIntervals(iv); out.intervals.count = sp.idx.length; out.intervals.threshold = sp.threshold;
      out.poisson = poissonCounts(sp.idx, n, opt.window ?? 1000);
    }
    out.streaks = streaks(s); out.structural = structural(calm);
    out.digits = digits(P.slice(-300000));
    return out;
  }

  const api = { timeBuckets, rhythm, driftPersistence, candleSequences, moments, acf, pacf, ljungBox, runsTest, conditional, fitContinuous, fitIntervals, poissonCounts, streaks, structural, digits, directionModels, spikeModels, rangeAhead, fullReport, signs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Research = api;
})(typeof self !== 'undefined' ? self : this);
