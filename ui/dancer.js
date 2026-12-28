const body = document.getElementById('b'), v = [...document.querySelectorAll('video')], c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
let on = 0, me, solid = false, held = false, beat = { playing: false }, still = false, pose = '';
// two players take turns so the loop never stutters
let act = 0; // the player that should be running, even before its first picture is up
const start = i => { act = i; const n = v[i]; n.playbackRate = rate(); if (!still) n.play().catch(() => {}); n.requestVideoFrameCallback(() => { v[i].classList.add('on'); v[1 - i].classList.remove('on'); on = i; const o = v[1 - i]; o.pause(); o.currentTime = 0; }); };
v.forEach((x, i) => x.addEventListener('ended', () => start(1 - i)));
let now = 1; const rate = () => me.music ? now : me.speed;
const song = new Audio(); song.loop = true; let songSrc = null; function sing() { // the person's own sound runs at its own length, whatever the animation does
  if (songSrc !== me.own) { songSrc = me.own; if (songSrc) song.src = songSrc; else { song.pause(); song.removeAttribute('src'); } } if (!songSrc) return; song.volume = me.ownVol || 0; if (me.ownVol && !me.paused) song.play().catch(() => {}); else song.pause(); }
const flip = () => me.flip ? 'scaleX(-1) ' : '', look = () => { body.style.opacity = me.opacity; v.forEach(x => { x.volume = me.sound || 0; x.muted = !me.sound; }); sing(); if (me.paused) wake(false); if (!me.music) { pose = ''; body.style.transform = flip(); wake(!me.paused); v.forEach(x => x.playbackRate = me.speed); } };
const wake = y => { if (y === !still) return; still = !y; y ? v[act].play().catch(e => console.log('play', e.message)) : v.forEach(x => x.pause()); };

// ---- learn where the clip itself lands its moves: poses hold still for an instant on the beat
const BINS = 96, move = new Float32Array(BINS), seen = new Uint8Array(BINS), mc = document.createElement('canvas'), mg = mc.getContext('2d', { willReadFrequently: true }); mc.width = mc.height = 24; let prev = null, prevT = 0;
function learn() { const x = v[on]; if (x.readyState < 2 || !x.duration) return; const t = x.currentTime; if (t === prevT) return; mg.clearRect(0, 0, 24, 24); mg.drawImage(x, 0, 0, 24, 24); const d = mg.getImageData(0, 0, 24, 24).data; if (prev && t > prevT && t - prevT < .15) { let s = 0; for (let i = 0; i < d.length; i += 4) s += Math.abs(d[i + 3] - prev[i + 3]) + Math.abs(d[i + 1] - prev[i + 1]); const b = Math.min(BINS - 1, t / x.duration * BINS | 0); move[b] = s / (t - prevT); seen[b] = 1; } prev = d; prevT = t; }
function accent(N) { let best = 0, low = Infinity, n = 0; for (const s of seen) n += s; if (n < 20) return 0; const val = q => { let s = 0, w = 0; for (let k = -2; k <= 2; k++) { const i = ((Math.round(q) + k) % BINS + BINS) % BINS; if (seen[i]) { s += move[i]; w++; } } return w ? s / w : 1e6; }; for (let o = 0; o < 1; o += .05) { let c = 0; for (let k = 0; k < N; k++) c += val((k + o) / N * BINS); if (c < low) { low = c; best = o; } } return best; }

let N = 0, off = 0, lastN = 0, learned = false;
function frame() {
  requestAnimationFrame(frame); if (!me?.music || me.paused) return; learn(); const x = v[on], L = x.duration, t = Date.now() / 1000;
  if (!beat.playing) { wake(false); if (pose !== 'rest') { pose = 'rest'; body.style.transform = flip() + 'scale(.94)'; } return; } // waits for the music
  wake(true); const P = beat.period; if (!P || !L) { now = me.speed; return; }
  const ph = (t - beat.anchor) / P, f = ph - Math.floor(ph);
  if (t - lastN > 1) { lastN = t; const n = Math.max(1, Math.round(L / (P * me.speed))), full = seen.reduce((s, q) => s + q, 0) > BINS * .55; if (n !== N || (full && !learned)) { N = n; off = accent(N); learned = full; } }
  const base = L / (N * P); let e = (x.currentTime / L * N - off - ph) % 1; if (e > .5) e -= 1; if (e < -.5) e += 1; // how far ahead of the music we are, in beats
  const want = Math.max(.35, Math.min(2.5, base * (1 - e * .5))); if (Math.abs(want - now) > .02) { now = want; x.playbackRate = now; }
  const hit = Math.exp(-f * 7), hop = Math.sin(Math.PI * f); body.style.transform = `${flip()}translateY(${-hop * 3}%) scale(${.94 + hit * .02}, ${.94 - hit * .055})`; pose = 'on';
}
requestAnimationFrame(frame);
cl.on('beat', b => { beat = b; });
cl.me().then(d => { if (!d) return; me = d; v.forEach(x => x.src = d.src); look(); start(0); });
cl.on('dancer', d => { if (!me) return; const nu = d.src && d.src !== me.src; Object.assign(me, d); pose = ''; if (nu) { seen.fill(0); learned = false; N = 0; prev = null; still = false; v.forEach(x => { x.src = d.src; x.classList.remove('on'); }); start(0); } look(); });

// only the cutout itself catches the mouse, the empty space around it does not
function hit(e) {
  const x = v[on]; if (!x.videoWidth) return false; let px = e.clientX / innerWidth, py = e.clientY / innerHeight; if (px < 0 || py < 0 || px > 1 || py > 1) return false; if (me.flip) px = 1 - px;
  c.width = 9; c.height = 9; const k = x.videoWidth / innerWidth, q = e.wide ? 34 : 11; g.clearRect(0, 0, 9, 9); g.drawImage(x, (px * innerWidth - q) * k, py * x.videoHeight - q * k, 2 * q * k, 2 * q * k, 0, 0, 9, 9); // forgiving: within 11 pixels counts, more at the moment of a press, since an arm may just have swung away
  const d = g.getImageData(0, 0, 9, 9).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 60) return true; return false;
}
let near = 0, grip = null, fade; const fr = document.getElementById('fr'), GRIP = 26;
const cornerAt = (x, y) => { const n = y < GRIP ? 'n' : y > innerHeight - GRIP ? 's' : '', w = x < GRIP ? 'w' : x > innerWidth - GRIP ? 'e' : ''; return n && w ? n + w : null; };
const frame2 = on => { clearTimeout(fade); fr.classList.toggle('on', on); if (on) fade = setTimeout(() => frame2(false), 1600); };
// a moving dancer stays grabbable for a moment, so it can't wriggle out from under the pointer
cl.on('mouse', p => {
  if (!me) return; if (p.gone) { if (!held) { frame2(false); near = 0; grip = null; } return; }
  if (held && !p.down) { held = false; body.classList.remove('held'); } if (held) return; const t = performance.now(), shown = fr.classList.contains('on'); if (hit({ clientX: p.x, clientY: p.y, wide: p.down })) { near = t; frame2(true); }
  grip = shown || t - near < 1600 && near ? cornerAt(p.x, p.y) : null; if (grip) frame2(true); const s = !!grip || t - near < 1100 && near > 0; document.documentElement.style.cursor = grip ? (grip === 'nw' || grip === 'se' ? 'nwse-resize' : 'nesw-resize') : ''; // once touched, anywhere inside the frame will grab it
  if (s !== solid) { solid = s; body.classList.toggle('hot', s && !grip); } if (grip) body.classList.remove('hot'); cl.tell('solid', grip || s);
});
body.addEventListener('pointerdown', e => { if (e.button) return; held = true; body.classList.add('held'); body.setPointerCapture(e.pointerId); const g = fr.classList.contains('on') && cornerAt(e.clientX, e.clientY); g ? cl.tell('grip', g) : cl.tell('drag', true); }); // a click is only ever for moving
const drop = () => { if (held) { held = false; body.classList.remove('held'); cl.tell('drag', false); } };
body.addEventListener('pointerup', drop); body.addEventListener('lostpointercapture', drop); body.addEventListener('pointercancel', drop);
addEventListener('contextmenu', e => { e.preventDefault(); drop(); cl.tell('menu'); });
addEventListener('wheel', e => cl.tell('wheel', e.deltaY < 0), { passive: true });
