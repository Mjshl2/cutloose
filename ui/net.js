// Playing together over the internet. Loaded before everything else.
// Both PCs run the very same game, step by step: same clock, same dice, same buttons. The host plays ahead and sends, for every
// step, which buttons were pressed and the few answers that could differ between two PCs (what a shot hit on a moving picture).
// So nothing but a few bytes a step goes over the line, and both see it in full quality.
const NET = window.NET = (() => {
  const P = performance, rnow = P.now.bind(P), rraf = requestAnimationFrame.bind(window), rst = setTimeout.bind(window), rct = clearTimeout.bind(window), rrand = Math.random, STEP = 1000 / 60;
  const N = { on: false, host: false, lobby: false, guest: false, me: 0, skip: false, w: 1600, h: 900, s: 1, ox: 0, oy: 0, drift: 0, healed: 0, ticks: 0, lag: 0, A: null, send() {}, over() {}, rst, rnow };
  let vt = 1e9, off = 0, R = 0, inT = false, Q = [], TM = new Map(), tid = 1e9, seq = 0, holds = 0, bar = 0, seed = 0, pend = [], ora = [], recs = [], bars = {}, acks = {}, out = [], busy = false, lastF = 0, acc = 0, odd = 0, slowF = 0, frames = 0, run4 = 0, lastRx = 0;
  const now = () => N.on ? vt : rnow() + off; P.now = now;
  const dice = () => { R = R + 0x6D2B79F5 | 0; let t = Math.imul(R ^ R >>> 15, 1 | R); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  Math.random = () => N.on && inT ? dice() : rrand();
  window.requestAnimationFrame = cb => { if (N.on) { Q.push(cb); return 0; } return rraf(() => N.on ? Q.push(cb) : cb(now())); };
  window.setTimeout = (cb, ms = 0, ...a) => { if (!N.on) return rst(cb, ms, ...a); const id = ++tid; TM.set(id, { due: vt + Math.max(0, +ms || 0), n: ++seq, f: () => cb(...a) }); return id; };
  window.clearTimeout = id => { if (id > 1e9) TM.delete(id); else rct(id); };
  const chan = new MessageChannel(), waiting = []; chan.port1.onmessage = () => waiting.shift()?.(); const macro = () => new Promise(r => { waiting.push(r); chan.port2.postMessage(0); });
  // things that only look or sound nice may go differently on each side: they use their own dice
  N.own = f => function (...a) { const was = inT; inT = false; try { return f.apply(this, a); } finally { inT = was; } };
  // a question only the host answers. The guest gets that answer, so the two can't disagree
  N.ask = f => { if (!N.on || !inT) return f(); if (N.host) { const r = f() ?? null; ora.push(r); return r; } if (!ora.length) { N.drift++; return f(); } return ora.shift(); };
  // wait for something that takes as long as it takes, such as building a place. The game stands still on both sides until both are done
  N.hold = p => { if (!N.on) return p; holds++; const me = run4, k = ++bar; return new Promise((res, rej) => { const fin = async f => { if (me !== run4) return; if (N.host) { while (!acks[k] && !N.solo && N.on && me === run4) await new Promise(r => rst(r, 15)); } else { flushIn(); N.send({ t: 'b', k }); while (!bars[k] && N.on && me === run4) await new Promise(r => rst(r, 15)); } if (me !== run4 || !N.on) return; while (busy) await new Promise(r => rst(r, 1)); R = seed + k * 7919 | 0; ora = N.host ? [] : bars[k].o || []; inT = true; f(); await macro(); inT = false; if (N.host) { N.send({ t: 'B', k, o: ora }); ora = []; } holds--; }; Promise.resolve(p).then(v => fin(() => res(v)), e => { if (N.on) { N.send({ t: 'fail' }); N.over('fail'); } fin(() => rej(e)); }); }); };
  const nums = o => { const L = []; for (const k of Object.keys(o).sort()) { const v = o[k]; if (typeof v === 'number' && Number.isFinite(v) && k !== 'q9') L.push(k, v); } return L; };
  const snap = () => N.A.roots().filter(Boolean).map(nums);
  function heal(S) { // compares with the host, and takes over its numbers where they differ
    const me = N.A.roots().filter(Boolean), L = me.map(nums); let same = L.length === S.length, fixed = 0; if (same) for (let i = 0; i < L.length; i++) { const a = L[i], b = S[i]; if (!Array.isArray(b) || a.length !== b.length) { same = false; continue; } for (let j = 0; j < a.length; j += 2) if (a[j] !== b[j]) same = false; else if (Math.abs(a[j + 1] - b[j + 1]) > 1e-6 && Number.isFinite(b[j + 1])) { const d = Object.getOwnPropertyDescriptor(me[i], a[j]); if (d?.writable) { me[i][a[j]] = b[j + 1]; fixed++; } } }
    if (fixed) N.healed++; odd = same ? 0 : odd + 1; if (odd >= 10) { odd = 0; N.lost = (N.lost || 0) + 1; N.send({ t: 'bad' }); } }
  async function step(rec) {
    inT = true; vt += STEP; N.ticks++; try { for (const e of rec.e || []) N.A.ev(e.p ? 1 : 0, e); } catch (e) { console.error('net event', e); }
    const due = [...TM].filter(q => q[1].due <= vt).sort((a, b) => a[1].due - b[1].due || a[1].n - b[1].n); for (const [id, t] of due) if (TM.delete(id)) try { t.f(); } catch (e) { console.error(e); }
    const L = Q; Q = []; for (const cb of L) try { cb(vt); } catch (e) { console.error(e); } await macro(); inT = false; }
  async function tick() { // one step of the game
    if (N.host) { const rec = { r: R }; if (pend.length) { rec.e = pend; pend = []; } ora = []; await step(rec); if (ora.length) rec.o = ora; ora = []; if (N.ticks % 15 === 0 && !holds) rec.h = snap(); out.push(rec); return; }
    const rec = recs.shift(); if (R !== (rec.r | 0)) { N.drift++; R = rec.r | 0; } ora = Array.isArray(rec.o) ? rec.o : []; await step(rec); if (rec.h && !holds) heal(rec.h); }
  let moved = null, inq = []; const flushIn = () => { if (moved) { inq.push(moved); moved = null; } if (!inq.length) return; if (N.host) pend.push(...inq); else N.send({ t: 'i', e: inq }); inq = []; };
  N.input = e => { if (!N.on) return; e.p = N.me; if (e.k === 'm') moved = e; else { if (moved) { inq.push(moved); moved = null; } inq.push(e); } };
  N.event = e => { if (N.host && N.on) pend.push({ ...e, p: 0 }); };
  async function frame() {
    if (!N.on) return; const me = run4, t = rnow(); let d = t - lastF; lastF = t; if (Math.abs(d - STEP) < 2.5) d = STEP; N.A?.pads?.(Math.min(.05, d / 1000)); flushIn(); acc = Math.min(acc + d, STEP * 5); let n = Math.floor(acc / STEP + .001); acc -= n * STEP;
    if (!N.host) { N.lag = recs.length; if (recs.length > 7) n += Math.min(10, Math.ceil((recs.length - 3) / 4)); else if (!recs.length) N.dry = true; if (N.dry && (recs.length > 2 || t - lastRx > 90)) N.dry = false; n = N.dry ? 0 : Math.min(n, recs.length); }
    busy = true; for (let i = 0; i < n && N.on && me === run4 && !holds; i++) { N.skip = i < n - 1; await tick(); } N.skip = false; busy = false; if (!N.on || me !== run4) return;
    if (N.host && out.length) { N.send({ t: 'k', k: out }); out = []; } N.A?.look?.();
    slowF = slowF * .95 + (rnow() - t) * .05; if (++frames > 70 && slowF > 20) { frames = 0; N.A?.ease?.(); } }
  function pump() { if (!N.on) return; const me = run4; let went = false; const go = () => { if (went || me !== run4) return; went = true; frame().catch(e => console.error(e)).finally(() => me === run4 && pump()); }; rraf(go); rst(go, 120); }
  // ---- what comes in while playing
  const fine = v => typeof v === 'number' && Number.isFinite(v), KEYS = new Set(['m', 'd', 'u', 'kd', 'ku', 'esc', 'ui', 'r']);
  N.take = m => { // returns true when it was for the game itself
    if (m.t === 'i') { if (!N.host || !N.on || !Array.isArray(m.e)) return true; for (const e of m.e.slice(0, 60)) if (e && KEYS.has(e.k)) pend.push({ p: 1, k: e.k, ...(fine(e.x) && fine(e.y) ? { x: Math.max(0, Math.min(N.w, e.x)), y: Math.max(0, Math.min(N.h, e.y)) } : {}), ...(typeof e.c === 'string' ? { c: e.c.slice(0, 20) } : {}), ...(fine(e.b) ? { b: e.b | 0 } : {}) }); return true; }
    if (m.t === 'k') { if (!N.host && N.on && Array.isArray(m.k)) lastRx = rnow(); if (!N.host && N.on && Array.isArray(m.k)) for (const r of m.k) if (r && fine(r.r)) recs.push(r); return true; }
    if (m.t === 'b') { acks[m.k] = true; return true; } if (m.t === 'B') { bars[m.k] = m; return true; }
    if (m.t === 'bad') { if (N.host && N.on) pend.push({ p: 0, k: 're' }); return true; } return false; };
  const fit = () => { const w = innerWidth, h = innerHeight; N.s = Math.min(w / N.w, h / N.h); N.ox = (w - N.w * N.s) / 2; N.oy = (h - N.h * N.s) / 2; const b = document.body.style; b.transform = `translate(${N.ox}px,${N.oy}px) scale(${N.s})`; };
  N.enter = async (host, sd, A, clock) => { // from here on the game's clock only moves when we say so
    run4++; Object.assign(N, { host, me: host ? 0 : 1, A, drift: 0, healed: 0, ticks: 0, dry: true, lost: 0, solo: false }); seed = sd | 0; vt = Math.ceil((rnow() + off) / 1e9 + .000001) * 1e9; Q = []; TM.clear(); seq = holds = bar = odd = 0; pend = []; inq = []; moved = null; ora = []; recs = []; bars = {}; acks = {}; out = []; acc = 0; frames = 0; slowF = 0; N.on = true; document.documentElement.classList.add('net-on'); fit(); dispatchEvent(new Event('resize'));
    for (let i = 0; i < 100 && !Q.length; i++) await new Promise(r => rst(r, 20)); await new Promise(r => rst(r, 60)); vt = clock; R = seed; };
  N.go = () => { lastF = rnow(); pump(); };
  N.exit = () => { if (!N.on) return; run4++; off = vt - rnow() + 1; N.on = false; inT = false; N.skip = false; for (const cb of Q) window.requestAnimationFrame(cb); Q = []; for (const t of TM.values()) rst(t.f, Math.min(3000, Math.max(0, t.due - vt))); TM.clear(); document.documentElement.classList.remove('net-on'); document.body.style.transform = ''; dispatchEvent(new Event('resize')); };
  addEventListener('resize', () => N.on && fit(), true);
  // ---- buttons go to the game through the line, never straight in
  const xy = e => ({ x: Math.round((e.clientX - N.ox) / N.s * 10) / 10, y: Math.round((e.clientY - N.oy) / N.s * 10) / 10 }), GO = ['next', 'res', 'retry', 'again'], OUT = ['x2', 'x3', 'x4', 'x5'];
  const eat = (type, f) => addEventListener(type, e => { if (!N.on || e.netok || e.target.closest?.('.netui')) return; e.stopImmediatePropagation(); f(e); }, { capture: true, passive: false });
  eat('mousemove', e => { const q = xy(e); N.A?.mine?.(q); N.input({ k: 'm', ...q }); }); eat('mousedown', e => { if (!e.target.closest?.('.card')) { e.preventDefault(); N.input({ k: 'd', b: e.button, ...xy(e) }); } }); eat('mouseup', e => N.input({ k: 'u', b: e.button }));
  eat('contextmenu', e => e.preventDefault()); eat('blur', () => N.input({ k: 'u', b: 9 }));
  eat('click', e => { const b = e.target.closest?.('.card button'); if (!b) return; if (GO.includes(b.id)) N.input({ k: 'ui', c: b.id }); else if (OUT.includes(b.id)) N.leave?.(b.id === 'x2'); });
  eat('keydown', e => { if (e.key === 'Tab' || e.altKey || e.key === 'F4') return; e.preventDefault(); if (e.repeat) return; if (e.key === 'Escape') return N.input({ k: 'esc' }); if (e.key === 'Backspace') { if (N.A.paused()) N.leave?.(); else N.input({ k: 'esc' }); return; } if (e.key === 'Enter' && !N.A.playing()) return N.input({ k: 'ui', c: N.A.paused() ? 'res' : 'next' }); N.input({ k: 'kd', c: e.code }); }); eat('keyup', e => N.input({ k: 'ku', c: e.code }));
  return N;
})();
