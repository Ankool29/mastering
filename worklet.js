// Mastering de poche — moteur audio (AudioWorklet), version 4
//
// Chaîne (dans l'ordre) :
//   gain d'entrée → égaliseur 7 bandes (stéréo / mid / side) → compresseur de bus (filtre de détection, mix)
//   → multibande 3 bandes (Linkwitz-Riley 24 dB/oct, compensation de phase) → mono des graves → largeur
//   → saturation (Airwindows) → gain du limiteur → clipper suréchantillonné 2× → limiteur à crête réelle
//   → mesures (énergie pondérée K, crête, crête réelle, corrélation, réductions de gain)
//
// processorOptions.stage : 'all' (défaut), 'pre' (jusqu'à la saturation, sans latence) ou 'post' (du gain du
// limiteur à la sortie). La latence de 'post' et 'all' vaut toujours OS_LAT + TP_LAT + L - 1 échantillons.
//
// Saturations « PurestDrive » et « Spiral » : algorithmes d'Airwindows (Chris Johnson, airwindows.com),
// portés en JavaScript. Code Airwindows sous licence MIT :
//   Copyright (c) airwindows / Chris Johnson
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
//   associated documentation files (the "Software"), to deal in the Software without restriction,
//   including without limitation the rights to use, copy, modify, merge, publish, distribute,
//   sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions: The above copyright notice and this
//   permission notice shall be included in all copies or substantial portions of the Software.
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.

const OS_LAT = 47;   // suréchantillonneur du clipper
const TP_LAT = 6;    // détection de crête réelle (filtre BS.1770, 12 coefficients)
const HALF_PI = Math.PI / 2;
const SPIRAL_MAX = 1.2533141373155;
const EQ_TYPES = ['hp', 'ls', 'pk', 'pk', 'pk', 'hs', 'lp'];

// Coefficients de suréchantillonnage 4× de la recommandation ITU-R BS.1770-4, annexe 2 (du plus récent au plus ancien)
const TPC = [
  [0.0017089844, 0.0109863280, -0.0196533200, 0.0332031250, -0.0594482420, 0.1373291000, 0.9721679700, -0.1022949200, 0.0476074220, -0.0266113280, 0.0148925780, -0.0083007813],
  [-0.0291748050, 0.0292968750, -0.0517578120, 0.0891113280, -0.1665039100, 0.4650878900, 0.7797851600, -0.2003173800, 0.1015625000, -0.0582275400, 0.0330810550, -0.0189208980],
  [-0.0189208980, 0.0330810550, -0.0582275400, 0.1015625000, -0.2003173800, 0.7797851600, 0.4650878900, -0.1665039100, 0.0891113280, -0.0517578120, 0.0292968750, -0.0291748050],
  [-0.0083007813, 0.0148925780, -0.0266113280, 0.0476074220, -0.1022949200, 0.9721679700, 0.1373291000, -0.0594482420, 0.0332031250, -0.0196533200, 0.0109863280, 0.0017089844]
];

function kCoeffs(fs) {
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196, K = Math.tan(Math.PI * f0 / fs);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416), a0 = 1 + K / Q + K * K;
  const pb = [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0];
  const pa = [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0];
  f0 = 38.13547087602444; Q = 0.5003270373238773; K = Math.tan(Math.PI * f0 / fs);
  const d = 1 + K / Q + K * K;
  return { pb, pa, rb: [1, -2, 1], ra: [1, 2 * (K * K - 1) / d, (1 - K / Q + K * K) / d] };
}

// Filtres biquadratiques (formules de l'Audio EQ Cookbook de R. Bristow-Johnson), normalisés a0 = 1
function design(type, f, g, q, fs) {
  f = Math.min(Math.max(f, 5), fs * 0.49);
  const w = 2 * Math.PI * f / fs, c = Math.cos(w), s = Math.sin(w), al = s / (2 * Math.max(q, 0.05)), A = Math.pow(10, g / 40), sA = 2 * Math.sqrt(A) * al;
  let b0, b1, b2, a0, a1, a2;
  switch (type) {
    case 'pk': b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A; break;
    case 'ls': b0 = A * ((A + 1) - (A - 1) * c + sA); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - sA);
      a0 = (A + 1) + (A - 1) * c + sA; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - sA; break;
    case 'hs': b0 = A * ((A + 1) + (A - 1) * c + sA); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - sA);
      a0 = (A + 1) - (A - 1) * c + sA; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - sA; break;
    case 'lp': b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
    case 'hp': b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
    case 'ap': b0 = 1 - al; b1 = -2 * c; b2 = 1 + al; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
    default: return [1, 0, 0, 0, 0];
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

class BQ {
  constructor() { this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.z1 = 0; this.z2 = 0; }
  set(c) { this.b0 = c[0]; this.b1 = c[1]; this.b2 = c[2]; this.a1 = c[3]; this.a2 = c[4]; }
  run(x) { const y = this.b0 * x + this.z1; this.z1 = this.b1 * x - this.a1 * y + this.z2; this.z2 = this.b2 * x - this.a2 * y; return y; }
}
const bqs = n => Array.from({ length: n }, () => new BQ());

function halfband(C) {
  const I0 = x => { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (x / (2 * k)) ** 2; s += t; } return s; };
  const beta = 8, h = new Float64Array(2 * C + 1);
  for (let k = 0; k <= 2 * C; k++) {
    const t = k - C, r = t / C;
    const ideal = t === 0 ? 0.5 : (t % 2 === 0 ? 0 : Math.sin(Math.PI * t / 2) / (Math.PI * t));
    h[k] = ideal * I0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / I0(beta);
  }
  let se = 0; for (let k = 0; k <= 2 * C; k += 2) se += h[k];
  const he = new Float64Array(C + 1);
  for (let j = 0; j <= C; j++) he[j] = h[2 * j] * 0.5 / se;
  return he;
}

// gain d'un compresseur (dB, négatif) pour un niveau x (dB), avec genou doux de largeur K
function gainComputer(x, T, R, K) {
  const o = x - T, s = 1 / R - 1;
  if (K > 0.01) {
    if (2 * o < -K) return 0;
    if (2 * o <= K) { const t = o + K / 2; return s * t * t / (2 * K); }
    return s * o;
  }
  return o > 0 ? s * o : 0;
}

// crête réelle autour des échantillons n-6 et n-5 d'un historique circulaire de 12 valeurs (p = le plus récent)
function tpk(h, p) {
  let m = 0;
  for (let ph = 0; ph < 4; ph++) {
    const c = TPC[ph]; let y = 0;
    for (let k = 0, q = p; k < 12; k++) { y += c[k] * h[q]; q = q === 0 ? 11 : q - 1; }
    if (y < 0) y = -y; if (y > m) m = y;
  }
  const s5 = Math.abs(h[(p + 7) % 12]), s6 = Math.abs(h[(p + 6) % 12]);
  return Math.max(m, s5, s6);
}

class Master extends AudioWorkletProcessor {
  constructor(o) {
    super();
    const op = (o && o.processorOptions) || {};
    const sr = sampleRate;
    this.meter = !!op.meter;
    this.stage = op.stage || 'all';
    this.pre = this.stage !== 'post';
    this.post = this.stage !== 'pre';
    const L = this.L = Math.max(2, Math.round(sr * 0.005));
    // égaliseur : 7 bandes × 2 voies × 2 étages (24 dB/oct pour la coupe-bas)
    this.eq = EQ_TYPES.map(() => [bqs(2), bqs(2)]);
    this.eqOn = EQ_TYPES.map(() => false); this.eqCh = EQ_TYPES.map(() => 0); this.eqSt = EQ_TYPES.map(() => 1);
    // compresseur
    this.sc = [new BQ(), new BQ()]; this.env = 0; this.ms = 0;
    // multibande : passe-bas / passe-haut LR4 à f1 et f2, passe-tout à f2 sur la bande grave
    this.x1L = [bqs(2), bqs(2)]; this.x1H = [bqs(2), bqs(2)]; this.x2L = [bqs(2), bqs(2)]; this.x2H = [bqs(2), bqs(2)]; this.ap2 = [new BQ(), new BQ()];
    this.mbEnv = [0, 0, 0]; this.bA = [0, 0, 0]; this.bB = [0, 0, 0];
    // mono des graves
    this.mono = bqs(2);
    // saturation
    this.pvA = 0; this.pvB = 0;
    // clipper suréchantillonné
    this.he = halfband(OS_LAT); this.R = OS_LAT + 1; this.op = 0;
    this.xs = [new Float64Array(this.R), new Float64Array(this.R)];
    this.we = [new Float64Array(this.R), new Float64Array(this.R)];
    this.wo = [new Float64Array(this.R), new Float64Array(this.R)];
    // limiteur à crête réelle
    this.th = [new Float64Array(12), new Float64Array(12)]; this.tp = 0;
    this.cap = L + 2; this.qv = new Float64Array(this.cap); this.qi = new Float64Array(this.cap); this.qh = 0; this.qn = 0; this.n = 0;
    this.box = new Float64Array(L).fill(1); this.sum = L; this.bi = 0; this.rg = 1;
    this.DR = L + 6; this.dl = new Float64Array(this.DR); this.dr = new Float64Array(this.DR); this.wp = 0;
    // mesures
    this.k = kCoeffs(sr); this.ks = new Float64Array(8); this.mh = [new Float64Array(12), new Float64Array(12)]; this.mp = 0;
    this.seg = Math.round(sr * 0.1); this.reset();
    this.p = {};
    this.set(op.params || {});
    this.port.onmessage = e => { if (e.data && e.data.t === 'p') this.set(e.data.p); };
  }

  reset() { this.acc = 0; this.cnt = 0; this.pk = 0; this.tpk = 0; this.lg = 1; this.cg = 0; this.clm = 1; this.mbg = [0, 0, 0]; this.sLR = 0; this.sLL = 0; this.sRR = 0; }

  set(p) {
    Object.assign(this.p, p);
    const q = this.p, sr = sampleRate, v = (x, d) => (x === undefined || x === null ? d : x);
    const tc = ms => Math.exp(-1 / (Math.max(0.05, ms) * 0.001 * sr));
    this.trim = Math.pow(10, v(q.trim, 0) / 20);
    // égaliseur
    this.eqAll = q.eqOn !== false;
    const bands = q.bands || [];
    EQ_TYPES.forEach((t, i) => {
      const b = bands[i] || {};
      this.eqOn[i] = !!b.on; this.eqCh[i] = b.ch | 0;
      const f = v(b.f, 1000), g = v(b.g, 0);
      if (t === 'hp' || t === 'lp') {
        const steep = (b.slope | 0) === 24 && t === 'hp';
        this.eqSt[i] = steep ? 2 : 1;
        const c1 = design(t, f, 0, steep ? 0.5411961 : v(b.q, 0.7071), sr), c2 = design(t, f, 0, 1.3065630, sr);
        this.eq[i].forEach(ch => { ch[0].set(c1); ch[1].set(c2); });
      } else {
        this.eqSt[i] = 1;
        const c = design(t, f, g, v(b.q, 0.7071), sr);
        this.eq[i].forEach(ch => ch[0].set(c));
      }
    });
    // compresseur
    this.cOn = !!q.cOn; this.cThr = v(q.cThr, -18); this.cRat = Math.max(1, v(q.cRat, 2)); this.cKnee = v(q.cKnee, 6);
    this.cA = tc(v(q.cAtt, 20)); this.cR = tc(v(q.cRel, 200)); this.cMk = Math.pow(10, v(q.cMk, 0) / 20);
    this.cMix = Math.min(1, Math.max(0, v(q.cMix, 100) / 100)); this.cRms = q.cDet === 'rms'; this.cRmsC = tc(10);
    this.cScOn = v(q.cSc, 20) > 20.5; const sc = design('hp', v(q.cSc, 20), 0, 0.7071, sr); this.sc.forEach(b => b.set(sc));
    // multibande
    this.mbOn = !!q.mbOn; this.mbSolo = v(q.mbSolo, -1);
    const f1 = v(q.mbF1, 150), f2 = Math.max(f1 * 1.5, v(q.mbF2, 2500));
    const l1 = design('lp', f1, 0, 0.7071, sr), h1 = design('hp', f1, 0, 0.7071, sr), l2 = design('lp', f2, 0, 0.7071, sr), h2 = design('hp', f2, 0, 0.7071, sr), a2 = design('ap', f2, 0, 0.7071, sr);
    for (let c = 0; c < 2; c++) {
      this.x1L[c].forEach(b => b.set(l1)); this.x1H[c].forEach(b => b.set(h1));
      this.x2L[c].forEach(b => b.set(l2)); this.x2H[c].forEach(b => b.set(h2)); this.ap2[c].set(a2);
    }
    const mb = q.mb || [];
    this.mbP = [0, 1, 2].map(i => { const b = mb[i] || {}; return { on: b.on !== false, T: v(b.thr, -20), R: Math.max(1, v(b.rat, 2)), A: tc(v(b.att, 20)), Rl: tc(v(b.rel, 200)), G: Math.pow(10, v(b.g, 0) / 20) }; });
    // stéréo
    this.w = v(q.width, 100) / 100; this.monoOn = v(q.monoF, 0) > 20.5;
    const mh = design('hp', v(q.monoF, 100), 0, 0.7071, sr); this.mono.forEach(b => b.set(mh));
    // saturation
    this.satOn = !!q.satOn; this.satSp = q.satType === 'sp'; this.sat = Math.min(1, Math.max(0, v(q.sat, 30) / 100));
    // clipper et limiteur
    this.drv = Math.pow(10, v(q.drive, 0) / 20);
    this.lim = q.limOn !== false;
    this.ceil = Math.pow(10, v(q.ceil, -1) / 20);
    this.rc = tc(v(q.lrel, 80));
    this.clip = !!q.clipOn;
    this.ct = this.ceil * Math.pow(10, v(q.clipT, 1) / 20);
    this.cs = this.ct * (1 - 0.5 * Math.min(1, Math.max(0, v(q.clipSoft, 50) / 100)));
  }

  clipf(a) {
    const ax = a < 0 ? -a : a, s = this.cs, T = this.ct;
    if (ax <= s) return a;
    const y = T - s < 1e-9 ? T : s + (T - s) * Math.tanh((ax - s) / (T - s));
    const r = ax / y; if (r > this.clm) this.clm = r;
    return a < 0 ? -y : y;
  }

  os(x, ch, p) {
    const he = this.he, R = this.R, C = OS_LAT, xs = this.xs[ch], we = this.we[ch], wo = this.wo[ch];
    xs[p] = x;
    let v0 = 0;
    for (let j = 0, q = p; j <= C; j++) { v0 += he[j] * xs[q]; q = q === 0 ? R - 1 : q - 1; }
    v0 *= 2;
    const v1 = xs[(p - (C - 1) / 2 + R) % R];
    we[p] = this.clip ? this.clipf(v0) : v0;
    wo[p] = this.clip ? this.clipf(v1) : v1;
    if (!this.clip) return xs[(p - C + R) % R];
    let y = 0;
    for (let j = 0, q = p; j <= C; j++) { y += he[j] * we[q]; q = q === 0 ? R - 1 : q - 1; }
    return y + 0.5 * wo[(p - (C + 1) / 2 + R) % R];
  }

  kw(x, o) {
    const k = this.k, s = this.ks;
    const y = k.pb[0] * x + s[o];
    s[o] = k.pb[1] * x - k.pa[1] * y + s[o + 1];
    s[o + 1] = k.pb[2] * x - k.pa[2] * y;
    const u = y + s[o + 2];
    s[o + 2] = -2 * y - k.ra[1] * u + s[o + 3];
    s[o + 3] = y - k.ra[2] * u;
    return u;
  }

  process(ins, outs) {
    const out = outs[0], oL = out[0], oR = out[1], N = oL.length;
    const inp = ins[0];
    const iL = inp && inp[0] ? inp[0] : null, iR = inp && inp[1] ? inp[1] : iL;
    const L = this.L, cap = this.cap, qv = this.qv, qi = this.qi, box = this.box;

    for (let i = 0; i < N; i++) {
      let a = iL ? iL[i] : 0, b = iR ? iR[i] : 0;

      if (this.pre) {
        a *= this.trim; b *= this.trim;

        // ---- Égaliseur ----
        if (this.eqAll) {
          for (let k = 0; k < 7; k++) {
            if (!this.eqOn[k]) continue;
            const f = this.eq[k], st = this.eqSt[k], ch = this.eqCh[k];
            if (ch === 0) {
              a = f[0][0].run(a); b = f[1][0].run(b);
              if (st === 2) { a = f[0][1].run(a); b = f[1][1].run(b); }
            } else {
              let m = (a + b) * 0.5, s = (a - b) * 0.5;
              if (ch === 1) { m = f[0][0].run(m); if (st === 2) m = f[0][1].run(m); }
              else { s = f[1][0].run(s); if (st === 2) s = f[1][1].run(s); }
              a = m + s; b = m - s;
            }
          }
        }

        // ---- Compresseur de bus ----
        if (this.cOn) {
          let da = a, db = b;
          if (this.cScOn) { da = this.sc[0].run(a); db = this.sc[1].run(b); }
          let lv;
          if (this.cRms) { const pw = (da * da + db * db) * 0.5; this.ms = this.cRmsC * this.ms + (1 - this.cRmsC) * pw; lv = Math.sqrt(this.ms) * 1.41421356; }
          else lv = Math.max(Math.abs(da), Math.abs(db));
          const x = lv > 1e-6 ? 20 * Math.log10(lv) : -120;
          const gr = gainComputer(x, this.cThr, this.cRat, this.cKnee);
          const co = gr < this.env ? this.cA : this.cR;
          this.env = co * this.env + (1 - co) * gr;
          const g = Math.pow(10, this.env / 20) * this.cMk, m = this.cMix;
          a = a * (1 - m) + a * g * m; b = b * (1 - m) + b * g * m;
          if (this.env < this.cg) this.cg = this.env;
        }

        // ---- Multibande ----
        if (this.mbOn) {
          const bA = this.bA, bB = this.bB;
          for (let c = 0; c < 2; c++) {
            const x = c === 0 ? a : b, t = c === 0 ? bA : bB;
            t[0] = this.ap2[c].run(this.x1L[c][1].run(this.x1L[c][0].run(x)));
            const rest = this.x1H[c][1].run(this.x1H[c][0].run(x));
            t[1] = this.x2L[c][1].run(this.x2L[c][0].run(rest));
            t[2] = this.x2H[c][1].run(this.x2H[c][0].run(rest));
          }
          a = 0; b = 0;
          for (let k = 0; k < 3; k++) {
            const P = this.mbP[k];
            let g = 1;
            if (P.on) {
              const lv = Math.max(Math.abs(bA[k]), Math.abs(bB[k]));
              const x = lv > 1e-6 ? 20 * Math.log10(lv) : -120;
              const gr = gainComputer(x, P.T, P.R, 6);
              const co = gr < this.mbEnv[k] ? P.A : P.Rl;
              this.mbEnv[k] = co * this.mbEnv[k] + (1 - co) * gr;
              if (this.mbEnv[k] < this.mbg[k]) this.mbg[k] = this.mbEnv[k];
              g = Math.pow(10, this.mbEnv[k] / 20) * P.G;
            }
            if (this.mbSolo >= 0 && this.mbSolo !== k) continue;
            a += bA[k] * g; b += bB[k] * g;
          }
        }

        // ---- Image stéréo ----
        if (this.monoOn || this.w !== 1) {
          const m = (a + b) * 0.5;
          let s = (a - b) * 0.5;
          if (this.monoOn) s = this.mono[1].run(this.mono[0].run(s));
          s *= this.w; a = m + s; b = m - s;
        }

        // ---- Saturation Airwindows ----
        if (this.satOn) {
          const m = this.sat;
          if (this.satSp) {
            let sa = a > SPIRAL_MAX ? SPIRAL_MAX : a < -SPIRAL_MAX ? -SPIRAL_MAX : a;
            let sb = b > SPIRAL_MAX ? SPIRAL_MAX : b < -SPIRAL_MAX ? -SPIRAL_MAX : b;
            sa = sa === 0 ? 0 : Math.sin(sa * Math.abs(sa)) / Math.abs(sa);
            sb = sb === 0 ? 0 : Math.sin(sb * Math.abs(sb)) / Math.abs(sb);
            a = a * (1 - m) + sa * m; b = b * (1 - m) + sb * m;
          } else {
            const da = a > HALF_PI ? HALF_PI : a < -HALF_PI ? -HALF_PI : a;
            const db = b > HALF_PI ? HALF_PI : b < -HALF_PI ? -HALF_PI : b;
            const sa = Math.sin(da), sb = Math.sin(db);
            let pa = Math.abs(this.pvA + sa) / 2 * m, pb = Math.abs(this.pvB + sb) / 2 * m;
            if (pa > 1) pa = 1; if (pb > 1) pb = 1;
            a = a * (1 - pa) + sa * pa; b = b * (1 - pb) + sb * pb;
            this.pvA = sa; this.pvB = sb;
          }
        }
      }

      if (this.post) {
        // ---- Gain du limiteur puis clipper suréchantillonné ----
        const lim = this.lim, c = this.ceil;
        const drv = lim ? this.drv : 1;
        a *= drv; b *= drv;
        { const p = this.op; a = this.os(a, 0, p); b = this.os(b, 1, p); this.op = (p + 1) % this.R; }

        // ---- Limiteur à crête réelle (détection 4× BS.1770, anticipation 5 ms) ----
        const tp = this.tp, h0 = this.th[0], h1 = this.th[1];
        h0[tp] = a; h1[tp] = b;
        const pk = lim ? Math.max(tpk(h0, tp), tpk(h1, tp)) : 0;
        this.tp = (tp + 1) % 12;
        const gt = lim && pk > c ? c / pk : 1;
        const n = this.n;
        while (this.qn > 0) { const bk = (this.qh + this.qn - 1) % cap; if (qv[bk] >= gt) this.qn--; else break; }
        const tl = (this.qh + this.qn) % cap; qv[tl] = gt; qi[tl] = n; this.qn++;
        while (qi[this.qh] <= n - L) { this.qh = (this.qh + 1) % cap; this.qn--; }
        const hold = qv[this.qh]; this.n = n + 1;
        if (hold < this.rg) this.rg = hold; else this.rg = hold + (this.rg - hold) * this.rc;
        this.sum += this.rg - box[this.bi]; box[this.bi] = this.rg; this.bi = (this.bi + 1) % L;
        if (this.bi === 0) { let s = 0; for (let j = 0; j < L; j++) s += box[j]; this.sum = s; }
        const g = this.sum / L;
        const DR = this.DR, wp = this.wp; this.dl[wp] = a; this.dr[wp] = b;
        const rp = (wp + 1) % DR; this.wp = rp;
        a = this.dl[rp] * g; b = this.dr[rp] * g;
        if (lim) {
          if (a > c) a = c; else if (a < -c) a = -c;
          if (b > c) b = c; else if (b < -c) b = -c;
          if (g < this.lg) this.lg = g;
        }
      }

      // ---- Mesures ----
      if (this.meter) {
        const ua = this.kw(a, 0), ub = this.kw(b, 4);
        this.acc += ua * ua + ub * ub;
        const ap = Math.max(Math.abs(a), Math.abs(b)); if (ap > this.pk) this.pk = ap;
        const mp = this.mp; this.mh[0][mp] = a; this.mh[1][mp] = b;
        const t = Math.max(tpk(this.mh[0], mp), tpk(this.mh[1], mp)); if (t > this.tpk) this.tpk = t;
        this.mp = (mp + 1) % 12;
        this.sLR += a * b; this.sLL += a * a; this.sRR += b * b;
        if (++this.cnt >= this.seg) {
          this.port.postMessage({ e: this.acc / this.seg, pk: this.pk, tp: Math.max(this.tpk, this.pk), lg: this.lg, cg: this.cg, cl: this.clm, mb: this.mbg.slice(), cor: this.sLL > 1e-12 && this.sRR > 1e-12 ? this.sLR / Math.sqrt(this.sLL * this.sRR) : 1 });
          this.reset();
        }
      }
      oL[i] = a; if (oR) oR[i] = b;
    }
    return true;
  }
}

registerProcessor('master', Master);
