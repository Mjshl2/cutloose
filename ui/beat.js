// Finds the beat in a stream of loudness-by-frequency snapshots.
class Beat {
  constructor() { this.hop = .01; this.n = 600; this.env = new Float32Array(this.n); this.prev = null; this.t = null; this.loud = 0; this.quiet = 99; this.period = 0; this.anchor = 0; this.sure = 0; this.last = 0; }
  push(bands, t, level) { // bands: energies in dB, low to high; t in seconds
    if (this.t == null) { this.t = t; this.prev = bands.slice(); return; }
    const dt = t - this.t; if (dt <= 0) return; if (dt > .5) { this.t = t; this.prev = bands.slice(); this.env.fill(0); return; }
    let f = 0; for (let i = 0; i < bands.length; i++) f += Math.max(0, bands[i] - this.prev[i]) * (i === 0 ? 2.2 : i === 1 ? 1.4 : .6); this.prev = bands.slice();
    const a = Math.floor(this.t / this.hop), b = Math.floor(t / this.hop); for (let k = a + 1; k <= b; k++) this.env[k % this.n] = k === b ? f : 0; this.t = t;
    this.quiet = level > .0015 ? 0 : this.quiet + dt; this.loud = this.loud * .9 + level * .1;
  }
  get playing() { return this.quiet < 1.2; }
  find() { // {period, anchor, sure}: beats land at anchor + k * period
    const N = this.n, end = Math.floor(this.t / this.hop), e = new Float32Array(N), s = new Float32Array(N); let m = 0;
    for (let i = 0; i < N; i++) e[i] = Math.min(60, this.env[(end + 1 + i) % N]); for (let i = 0; i < N; i++) { s[i] = (e[Math.max(0, i - 2)] + 2 * e[Math.max(0, i - 1)] + 3 * e[i] + 2 * e[Math.min(N - 1, i + 1)] + e[Math.min(N - 1, i + 2)]) / 9; m += s[i] / N; }
    let v = 0; for (let i = 0; i < N; i++) { s[i] -= m; v += s[i] * s[i]; } if (v < 1e-3) return null;
    const ac = L => { const k = Math.floor(L), f = L - k; let q = 0; for (let i = k + 1; i < N; i++) q += s[i] * (s[i - k] * (1 - f) + s[i - k - 1] * f); return q / v * N / (N - k); };
    let best = -1, P = 0; for (let L = 30; L <= 100; L += .5) { const w = Math.exp(-.5 * (Math.log2(L / 50) / .55) ** 2); let c = (ac(L) + .5 * ac(L * 2) + .3 * ac(L * 3)) * w; if (this.period && Math.abs(L * this.hop - this.period) < .02) c *= 1.15; if (c > best) { best = c; P = L; } }
    let fine = P, fb = -1; for (let L = P - 1; L <= P + 1; L += .1) { let c = 0; for (let k = 1; k <= 4; k++) if (L * k < N * .7) c += ac(L * k); if (c > fb) { fb = c; fine = L; } } P = fine;
    let off = 0, ob = -1e9; for (let o = 0; o < P; o++) { let c = 0; for (let x = N - 1 - o, w = 1; x >= 0; x -= P, w *= .93) c += s[Math.round(x)] * w; if (c > ob) { ob = c; off = o; } }
    const period = P * this.hop, anchor = (end - off) * this.hop; this.sure = best;
    // small nudges instead of jumps, so the dancing stays smooth
    if (this.period && Math.abs(period - this.period) < .025) { this.period += (period - this.period) * .3; const k = Math.round((anchor - this.anchor) / this.period), err = anchor - (this.anchor + k * this.period); this.anchor += k * this.period + err * (Math.abs(err) > this.period * .2 ? 1 : .4); } else { this.period = period; this.anchor = anchor; }
    return { period: this.period, anchor: this.anchor, sure: best };
  }
}
if (typeof module !== 'undefined') module.exports = { Beat };
