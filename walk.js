// Walking, jumping and falling between window tops. Pure logic, no Electron.
// windows: front to back [{id,x,y,w,h,max}], areas: [{x,y,width,height}] (screen minus taskbar)
function platforms(windows, areas) {
  const out = areas.map((a, i) => ({ id: 'floor' + i, x0: a.x, x1: a.x + a.width, y: a.y + a.height, area: a }));
  windows.forEach((w, k) => {
    if (w.max) return;
    let parts = [[w.x, w.x + w.w]];
    for (const f of windows.slice(0, k)) if (f.y < w.y + 2 && f.y + f.h > w.y) parts = parts.flatMap(([a, b]) => [[a, Math.min(b, f.x)], [Math.max(a, f.x + f.w), b]].filter(([p, q]) => q - p > 1));
    for (const [a, b] of parts) for (const s of areas) { const x0 = Math.max(a, s.x), x1 = Math.min(b, s.x + s.width); if (x1 - x0 > 60 && w.y > s.y + 40 && w.y < s.y + s.height - 24) out.push({ id: w.id, x0, x1, y: w.y, area: s }); }
  });
  return out;
}
const G = 2600; // pixels per second squared
class Walker {
  constructor(d, rnd = Math.random) { Object.assign(this, { x: d.x + d.w / 2, y: d.y + d.h, w: d.w, h: d.h, dir: rnd() < .5 ? -1 : 1, mode: 'fall', vx: 0, vy: 0, on: null, wait: 0, think: 1, rnd }); }
  fits(p) { return p.id.startsWith('floor') || p.y - this.h * .7 > p.area.y; }
  step(ps, dt) {
    dt = Math.min(dt, .05); const speed = Math.max(28, this.h * .22), r = this.rnd; ps = ps.filter(p => this.fits(p));
    const lo = Math.min(...ps.map(p => p.x0)), hi = Math.max(...ps.map(p => p.x1));
    if (this.mode === 'walk') {
      // stay glued to the same window even if it is being dragged about
      const mine = ps.filter(p => p.id === this.on.id), base = mine.find(p => this.x >= p.x0 - 2 && this.x <= p.x1 + 2 && Math.abs(p.y - this.on.y) < 1);
      let p = base; if (!p && mine.length) { p = mine.map(q => [Math.abs(q.x0 - this.on.x0) + Math.abs(q.y - this.on.y), q]).sort((a, b) => a[0] - b[0])[0][1]; if (Math.abs(p.y - this.y) > 400) p = null; else this.x += p.x0 - this.on.x0; if (p && (this.x < p.x0 - 2 || this.x > p.x1 + 2)) p = null; }
      if (!p) { this.fall(0); return this; }
      if (base && this.on.x0 !== p.x0 && Math.abs(p.x1 - p.x0 - (this.on.x1 - this.on.x0)) < 1) this.x += p.x0 - this.on.x0; // sideways drag
      this.on = p; this.y = p.y;
      if (this.wait > 0) { this.wait -= dt; return this; }
      this.x += this.dir * speed * dt; this.think -= dt;
      const m = Math.min(this.w * .22, (p.x1 - p.x0) / 3), end = this.dir > 0 ? this.x > p.x1 - m : this.x < p.x0 + m;
      if (this.think <= 0) { this.think = 2 + r() * 5; const c = r(); if (c < .3) { this.wait = 2 + r() * 5; return this; } if (c < .4) this.dir *= -1; else if (c < .75 && this.jump(ps)) return this; }
      if (end) {
        const c = r(), edge = this.dir > 0 ? p.x1 : p.x0, joined = ps.find(q => q !== p && Math.abs(q.y - p.y) < 3 && q.x0 <= edge + 3 && q.x1 >= edge - 3 && (this.dir > 0 ? q.x1 > edge + 4 : q.x0 < edge - 4));
        if (joined) { if (this.dir > 0 ? this.x >= edge : this.x <= edge) { this.on = joined; this.x = edge + this.dir * 3; } }
        else if (!p.id.startsWith('floor') && c < .45) { this.x = edge + this.dir * 4; this.fall(this.dir * speed); }
        else if (c < .75 && this.jump(ps, this.dir)) { /* leaping */ } else { this.dir *= -1; this.x = Math.max(p.x0 + m, Math.min(p.x1 - m, this.x)); }
      }
    } else {
      const y0 = this.y; this.vy += G * dt; this.y += this.vy * dt; this.x = Math.max(lo + 4, Math.min(hi - 4, this.x + this.vx * dt));
      if (this.vy > 0) {
        const land = ps.filter(p => this.x >= p.x0 && this.x <= p.x1 && p.y >= y0 - 2 && p.y <= this.y + 1).sort((a, b) => a.y - b.y)[0];
        if (land) { this.y = land.y; this.on = land; this.mode = 'walk'; this.vx = this.vy = 0; this.wait = .35; this.landed = true; }
        else if (this.y > Math.max(...ps.map(p => p.y)) + 5) { const f = ps.filter(p => p.id.startsWith('floor')).sort((a, b) => this.gap(a) - this.gap(b))[0]; this.x = Math.max(f.x0 + 4, Math.min(f.x1 - 4, this.x)); this.y = f.y; this.on = f; this.mode = 'walk'; this.vx = this.vy = 0; }
      }
    }
    return this;
  }
  gap(p) { return Math.max(p.x0 - this.x, this.x - p.x1, 0); }
  fall(vx) { this.mode = 'fall'; this.vx = vx; this.vy = 0; this.on = null; }
  jump(ps, side) { // an arc that really reaches the chosen window
    const up = Math.max(760, this.h * 2.4), across = Math.max(520, this.h * 2.4), m = this.w * .2;
    const c = ps.filter(p => p.id !== this.on.id && p.y < this.y + 700 && this.y - p.y < up).map(p => { const x = Math.max(p.x0 + Math.min(m, (p.x1 - p.x0) / 3), Math.min(p.x1 - Math.min(m, (p.x1 - p.x0) / 3), this.x + this.dir * 60)); return { p, x, dx: x - this.x }; }).filter(o => Math.abs(o.dx) < across && (!side || Math.sign(o.dx) === side) && !(o.p.y > this.y && ps.some(q => q.y >= this.y - 1 && q.y < o.p.y && o.x > q.x0 && o.x < q.x1)));
    if (!c.length) return false; const bag = c.flatMap(o => o.p.y < this.y - 5 ? [o, o, o] : [o]), t = bag[Math.floor(this.rnd() * bag.length)], peak = Math.min(this.y, t.p.y) - 50, v = Math.sqrt(2 * G * (this.y - peak)), time = v / G + Math.sqrt(2 * (t.p.y - peak) / G);
    this.mode = 'fall'; this.vy = -v; this.vx = t.dx / time; this.dir = Math.sign(t.dx) || this.dir; this.on = null; return true;
  }
}
module.exports = { platforms, Walker };
