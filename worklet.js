// Mastering de poche — processeur audio (AudioWorklet)
// Chaîne : compresseur → largeur stéréo → saturation → gain d'entrée → clipper (suréchantillonné 2×)
//          → limiteur à anticipation → mesure LUFS
// Latence fixe : (L-1) + OS_LAT échantillons (L = 5 ms), quels que soient les modules actifs.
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

const OS_LAT = 47;              // latence du suréchantillonneur, en échantillons
const HALF_PI = Math.PI / 2;
const SPIRAL_MAX = 1.2533141373155; // sommet de la courbe Spiral : au-delà elle se replierait

function halfband(C) {
  // filtre demi-bande de 2C+1 coefficients (fenêtre de Kaiser), C impair
  const I0 = x => { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (x / (2 * k)) ** 2; s += t; } return s; };
  const beta = 8, h = new Float64Array(2 * C + 1);
  for (let k = 0; k <= 2 * C; k++) {
    const t = k - C, r = t / C;
    const ideal = t === 0 ? 0.5 : (t % 2 === 0 ? 0 : Math.sin(Math.PI * t / 2) / (Math.PI * t));
    h[k] = ideal * I0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / I0(beta);
  }
  let se = 0; for (let k = 0; k <= 2 * C; k += 2) se += h[k];
  const he = new Float64Array(C + 1);
  for (let j = 0; j <= C; j++) he[j] = h[2 * j] * 0.5 / se; // phase paire, gain 0,5
  return he;
}

function kCoeffs(fs) {
  // Filtres de pondération K de la norme ITU-R BS.1770 (coefficients recalculés pour toute fréquence)
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K = Math.tan(Math.PI * f0 / fs);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416), a0 = 1 + K / Q + K * K;
  const pb = [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0];
  const pa = [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0];
  f0 = 38.13547087602444; Q = 0.5003270373238773; K = Math.tan(Math.PI * f0 / fs);
  const d = 1 + K / Q + K * K;
  return { pb, pa, rb: [1, -2, 1], ra: [1, 2 * (K * K - 1) / d, (1 - K / Q + K * K) / d] };
}

class Master extends AudioWorkletProcessor {
  constructor(o) {
    super();
    const op = (o && o.processorOptions) || {};
    const sr = sampleRate;
    const L = this.L = Math.max(2, Math.round(sr * 0.005));
    this.meter = !!op.meter;
    // file du minimum glissant (anticipation du limiteur)
    this.cap = L + 2; this.qv = new Float64Array(this.cap); this.qi = new Float64Array(this.cap);
    this.qh = 0; this.qn = 0; this.n = 0;
    // lissage en boîte + relâchement
    this.box = new Float64Array(L).fill(1); this.sum = L; this.bi = 0; this.rg = 1;
    // ligne à retard
    this.dl = new Float32Array(L); this.dr = new Float32Array(L); this.wp = 0;
    this.env = 0;
    // saturation (état PurestDrive)
    this.pvA = 0; this.pvB = 0;
    // clipper suréchantillonné 2× : historiques circulaires de C+1 valeurs par canal
    this.he = halfband(OS_LAT); this.R = OS_LAT + 1; this.op = 0;
    this.xs = [new Float64Array(this.R), new Float64Array(this.R)];
    this.we = [new Float64Array(this.R), new Float64Array(this.R)];
    this.wo = [new Float64Array(this.R), new Float64Array(this.R)];
    this.clm = 1;
    this.k = kCoeffs(sr); this.ks = new Float64Array(8);
    this.seg = Math.round(sr * 0.1); this.acc = 0; this.cnt = 0; this.pk = 0; this.lg = 1; this.cg = 0;
    this.p = {};
    this.set(op.params || {});
    this.port.onmessage = e => { if (e.data && e.data.t === 'p') this.set(e.data.p); };
  }

  set(p) {
    Object.assign(this.p, p);
    const q = this.p, sr = sampleRate, v = (x, d) => (x === undefined || x === null ? d : x);
    this.comp = q.compOn !== false;
    this.thr = v(q.thr, -18);
    this.ratio = Math.max(1, v(q.ratio, 2));
    this.aA = Math.exp(-1 / (Math.max(0.1, v(q.att, 20)) * 0.001 * sr));
    this.aR = Math.exp(-1 / (Math.max(1, v(q.rel, 200)) * 0.001 * sr));
    this.mk = Math.pow(10, v(q.mk, 0) / 20);
    this.w = v(q.width, 1);
    this.satOn = !!q.satOn; this.satSp = q.satType === 'sp'; this.sat = Math.min(1, Math.max(0, v(q.sat, 30) / 100));
    this.clip = !!q.clipOn;
    this.lim = q.limOn !== false;
    this.drv = Math.pow(10, v(q.drive, 0) / 20);
    this.ceil = Math.pow(10, v(q.ceil, -1) / 20);
    this.rc = Math.exp(-1 / (Math.max(1, v(q.lrel, 80)) * 0.001 * sr));
    this.ct = this.ceil * Math.pow(10, v(q.clipT, 1) / 20);           // seuil du clipper
    this.cs = this.ct * (1 - 0.5 * Math.min(1, Math.max(0, v(q.clipSoft, 50) / 100))); // début du genou
  }

  clipf(a) {
    const ax = a < 0 ? -a : a, s = this.cs, T = this.ct;
    if (ax <= s) return a;
    const y = T - s < 1e-9 ? T : s + (T - s) * Math.tanh((ax - s) / (T - s));
    const r = ax / y; if (r > this.clm) this.clm = r;
    return a < 0 ? -y : y;
  }

  // une voie du clipper : suréchantillonnage 2×, écrêtage, retour à la fréquence d'origine
  os(x, ch, p) {
    const he = this.he, R = this.R, C = OS_LAT, xs = this.xs[ch], we = this.we[ch], wo = this.wo[ch];
    xs[p] = x;
    let v0 = 0;
    for (let j = 0, q = p; j <= C; j++) { v0 += he[j] * xs[q]; q = q === 0 ? R - 1 : q - 1; }
    v0 *= 2;
    const v1 = xs[(p - (C - 1) / 2 + R) % R];
    we[p] = this.clip ? this.clipf(v0) : v0;
    wo[p] = this.clip ? this.clipf(v1) : v1;
    if (!this.clip) return xs[(p - C + R) % R]; // contourné : simple retard, même latence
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
    const L = this.L, cap = this.cap, qv = this.qv, qi = this.qi, box = this.box, dl = this.dl, dr = this.dr;
    const knee = 6, slope = 1 / this.ratio - 1, lim = this.lim, drv = lim ? this.drv : 1, c = this.ceil;

    for (let i = 0; i < N; i++) {
      let a = iL ? iL[i] : 0, b = iR ? iR[i] : 0;

      // Compresseur (stéréo lié, genou doux 6 dB)
      if (this.comp) {
        const lv = Math.max(Math.abs(a), Math.abs(b));
        const x = lv > 1e-6 ? 20 * Math.log10(lv) : -120;
        const ov = x - this.thr;
        let gr = 0;
        if (ov > knee / 2) gr = slope * ov;
        else if (ov > -knee / 2) { const t = ov + knee / 2; gr = slope * t * t / (2 * knee); }
        const co = gr < this.env ? this.aA : this.aR;
        this.env = co * this.env + (1 - co) * gr;
        const g = Math.pow(10, this.env / 20) * this.mk;
        a *= g; b *= g;
        if (this.env < this.cg) this.cg = this.env;
      } else if (this.env !== 0) { this.env = 0; }

      // Largeur stéréo (milieu / côtés)
      if (this.w !== 1) { const m = (a + b) * 0.5, s = (a - b) * 0.5 * this.w; a = m + s; b = m - s; }

      // Saturation Airwindows (à la fréquence d'origine, comme les plugins)
      if (this.satOn) {
        const m = this.sat;
        if (this.satSp) {
          // Spiral : sin(x·|x|) / |x|
          let sa = a > SPIRAL_MAX ? SPIRAL_MAX : a < -SPIRAL_MAX ? -SPIRAL_MAX : a;
          let sb = b > SPIRAL_MAX ? SPIRAL_MAX : b < -SPIRAL_MAX ? -SPIRAL_MAX : b;
          sa = sa === 0 ? 0 : Math.sin(sa * Math.abs(sa)) / Math.abs(sa);
          sb = sb === 0 ? 0 : Math.sin(sb * Math.abs(sb)) / Math.abs(sb);
          a = a * (1 - m) + sa * m; b = b * (1 - m) + sb * m;
        } else {
          // PurestDrive : sin() appliqué selon la moyenne avec l'échantillon précédent
          const da = a > HALF_PI ? HALF_PI : a < -HALF_PI ? -HALF_PI : a;
          const db = b > HALF_PI ? HALF_PI : b < -HALF_PI ? -HALF_PI : b;
          const sa = Math.sin(da), sb = Math.sin(db);
          let pa = Math.abs(this.pvA + sa) / 2 * m, pb = Math.abs(this.pvB + sb) / 2 * m;
          if (pa > 1) pa = 1; if (pb > 1) pb = 1;
          a = a * (1 - pa) + sa * pa; b = b * (1 - pb) + sb * pb;
          this.pvA = sa; this.pvB = sb;
        }
      }

      // Gain d'entrée puis clipper suréchantillonné
      a *= drv; b *= drv;
      { const p = this.op; a = this.os(a, 0, p); b = this.os(b, 1, p); this.op = (p + 1) % this.R; }

      // Limiteur à anticipation
      const pk = Math.max(Math.abs(a), Math.abs(b));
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
      const wp = this.wp; dl[wp] = a; dr[wp] = b;
      const rp = (wp + 1) % L; this.wp = rp;
      let ya = dl[rp] * g, yb = dr[rp] * g;
      if (lim) {
        if (ya > c) ya = c; else if (ya < -c) ya = -c;
        if (yb > c) yb = c; else if (yb < -c) yb = -c;
        if (g < this.lg) this.lg = g;
      }

      // Mesure (LUFS par tranches de 100 ms)
      if (this.meter) {
        const ua = this.kw(ya, 0), ub = this.kw(yb, 4);
        this.acc += ua * ua + ub * ub;
        const ap = Math.max(Math.abs(ya), Math.abs(yb)); if (ap > this.pk) this.pk = ap;
        if (++this.cnt >= this.seg) {
          this.port.postMessage({ e: this.acc / this.seg, pk: this.pk, lg: this.lg, cg: this.cg, cl: this.clm });
          this.acc = 0; this.cnt = 0; this.pk = 0; this.lg = 1; this.cg = 0; this.clm = 1;
        }
      }
      oL[i] = ya; if (oR) oR[i] = yb;
    }
    return true;
  }
}

registerProcessor('master', Master);
