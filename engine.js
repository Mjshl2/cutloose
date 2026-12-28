// Cutloose engine: video reading, AI cutout, compositing, export. Runs in its own process.
const { spawn } = require('child_process');
const zlib = require('zlib'), fs = require('fs'), path = require('path'), os = require('os');
const cfg = JSON.parse(process.argv[2]);           // {ffmpeg, models, temp, ort}
const ort = require('onnxruntime-node');
const port = process.parentPort || { postMessage: m => process.send(m), on: (e, f) => process.on(e, d => f({ data: d })) };
const send = m => port.postMessage(m);
const F32 = Float32Array;
const log = (...a) => { if (cfg.log) try { fs.appendFileSync(cfg.log, new Date().toISOString() + ' ' + a.map(x => x instanceof Error ? x.stack || x.message : typeof x === 'string' ? x : JSON.stringify(x)).join(' ') + '\n'); } catch {} };
try { if (cfg.log && fs.statSync(cfg.log).size > 4e5) fs.unlinkSync(cfg.log); } catch {}
log('start', cfg.version, os.release(), os.cpus()[0]?.model);
let settings = { device: 'gpu0' };

// ---------- ffmpeg helpers ----------
const live = new Set();
function ff(args, { onOut, onErr, input } = {}) {
  const p = spawn(cfg.ffmpeg, ['-hide_banner', '-nostdin', ...args].filter(a => !(input && a === '-nostdin')), { windowsHide: true });
  live.add(p); let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-20000); onErr && onErr(String(d)); });
  if (onOut) p.stdout.on('data', onOut); else p.stdout.resume();
  p.stdin.on('error', () => {});
  const done = new Promise((res, rej) => {
    p.on('error', rej);
    p.on('close', c => { live.delete(p); c === 0 ? res(err) : rej(Object.assign(new Error(lastLine(err)), { err })); });
  });
  done.catch(() => {});
  return { p, done };
}
const lastLine = e => (e.trim().split(/\r?\n/).pop() || 'Video tool stopped').slice(0, 300);
async function write(stream, buf) {
  if (stream.destroyed) throw new Error('The encoder stopped early');
  if (!stream.write(buf)) await new Promise((r, j) => { const ok = () => { stream.off('close', bad); r(); }, bad = () => { stream.off('drain', ok); j(new Error('The encoder stopped early')); }; stream.once('drain', ok); stream.once('close', bad); });
}

async function probe(file) {
  let t; try { t = await ff(['-i', file]).done; } catch (e) { t = e.err || ''; }
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(t);
  const v = /Stream #\S+.*?Video: (.*)/.exec(t);
  if (!v) throw new Error('No video track was found in that file.');
  const s = /(\d{2,5})x(\d{2,5})/.exec(v[1].replace(/\b0x[0-9a-f]+/gi, ''));
  const f = /([\d.]+) fps/.exec(v[1]) || /([\d.]+) tbr/.exec(v[1]);
  let w = +s[1], h = +s[2];
  const sar = /SAR (\d+):(\d+)/.exec(v[1]); if (sar && +sar[1] && +sar[2]) w = Math.round(w * sar[1] / sar[2]);
  if (/rotation of -?(90|270)/.test(t)) [w, h] = [h, w];
  return { file, w, h, fps: f ? +f[1] : 25, duration: d ? d[1] * 3600 + d[2] * 60 + +d[3] : 0 };
}
async function grab(file, t, width) {
  const b = [];
  await ff(['-ss', String(Math.max(0, t)), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-f', 'mjpeg', '-q:v', '4', 'pipe:1'], { onOut: d => b.push(d) }).done;
  return Buffer.concat(b);
}

// ---------- AI sessions ----------
const sess = {};
async function cpuSession(name) {
  return sess[name] ||= await ort.InferenceSession.create(path.join(cfg.models, name + '.onnx'), { executionProviders: ['cpu'], graphOptimizationLevel: 'all' });
}
let trackSess = null; // {key, s, where, eng}
const ROUTES = { gpu0: ['webgpu', 'dml0', 'cpu'], gpu1: ['dml1', 'webgpu', 'cpu'], cpu: ['cpu'] }, failed = new Set();
const provider = eng => eng === 'cpu' ? ['cpu'] : eng === 'webgpu' ? [{ name: 'webgpu' }, 'cpu'] : [{ name: 'dml', deviceId: +eng.slice(3) }, 'cpu'];
const canTry = eng => eng === 'cpu' || (process.platform === 'win32' || cfg.testGpu) && !failed.has(eng) && !(eng.startsWith('dml') && process.platform !== 'win32');
async function makeSession(kind, W, H, eng) {
  const o = { graphOptimizationLevel: 'all', freeDimensionOverrides: { H, W, h: H / 16, w: W / 16 }, executionProviders: provider(eng), logSeverityLevel: 3 };
  if (eng !== 'cpu') Object.assign(o, { enableMemPattern: false, executionMode: 'sequential' });
  return ort.InferenceSession.create(path.join(cfg.models, kind + '.onnx'), o);
}
async function dropSession() { if (trackSess) { const s = trackSess.s; trackSess = null; try { await s.release(); } catch {} } }
async function trackerSession(kind, W, H) {
  for (const eng of ROUTES[settings.device] || ROUTES.gpu0) {
    if (!canTry(eng) || failed.has(kind + ',' + eng)) continue; const key = [kind, W, H, eng].join(); if (trackSess?.key === key) return trackSess; await dropSession();
    try { const t = Date.now(), s = await makeSession(kind, W, H, eng); log('session', key, Date.now() - t + 'ms'); return trackSess = { key, s, eng, where: eng === 'cpu' ? 'processor' : 'graphics card', kind, W, H, checks: 0 }; }
    catch (x) { if (eng === 'cpu') throw x; failed.add(eng); log('session failed', key, x); }
  }
}
// the card must give the same answer as the processor, or it is not used
async function checkCard(ts, feed) {
  if (ts.eng === 'cpu' || ts.checks >= 2) return; ts.checks++;
  const c = await makeSession(ts.kind, ts.W, ts.H, 'cpu'), g = await ts.s.run(feed), r = await c.run(feed), rep = {}; let ok = true; await c.release();
  for (const k of Object.keys(r)) { let d = 0, m = 0, nan = 0; const x = g[k].data, y = r[k].data; for (let i = 0; i < x.length; i++) { const q = Math.abs(x[i] - y[i]); if (q !== q || q === Infinity) nan++; else { d += q; m += Math.abs(y[i]); } } rep[k] = [+(d / x.length).toExponential(2), +(m / x.length).toExponential(2), nan]; if (nan || (k === 'alpha' ? d / x.length > .02 : d > .12 * m + 1e-3 * x.length)) ok = false; }
  log('check', ts.key, ok ? 'ok' : 'MISMATCH', rep); if (!ok) throw new Error('This card gave a different answer');
}
async function testCard() {
  const W = 688, H = 384, out = [], img = new F32(W * H * 3).map((_, i) => .5 + .4 * Math.sin(i * .013) * Math.cos((i % W) * .05)), mask = new F32(W * H).map((_, i) => i % W > 250 && i % W < 400 && i / W > 100 && i / W < 300 ? 1 : 0); await dropSession();
  for (const [eng, name] of [['webgpu', 'Main graphics route'], ['dml0', 'Second graphics route'], ['dml1', 'Second graphics card'], ['cpu', 'Processor']]) {
    if (eng.startsWith('dml') && process.platform !== 'win32') continue;
    let s; try { s = await makeSession('track', W, H, eng); const ts = { s, eng, kind: 'track', W, H, key: 'test,' + eng, checks: 0 }, t = new Tracker(ts, W, H); await t.start(img, mask); await checkCard(ts, t.lastFeed); await t.step(img); await checkCard(ts, t.lastFeed); const t0 = Date.now(); let k = 0; while (k < 12 && Date.now() - t0 < 4000) { await t.step(img); k++; } const fps = k * 1000 / (Date.now() - t0); out.push({ name, ok: true, fps }); failed.delete(eng); }
    catch (x) { log('test failed', eng, x); out.push({ name, ok: false, why: String(x.message || x).replace(/\s+/g, ' ').slice(0, 160) }); } finally { try { await s?.release(); } catch {} }
  }
  log('card test', out); return out;
}
const T = (d, s) => new ort.Tensor('float32', d, s);
const S1 = v => T(new F32([v]), []);

class Tracker {
  constructor(ts, W, H) { Object.assign(this, { ts, s: ts.s, W, H, w: W / 16, h: H / 16, slots: 5, names: new Set(ts.s.inputNames) }); this.hw = this.w * this.h; }
  reset() {
    const { hw, slots } = this;
    this.mk = new F32(64 * slots * hw); this.ms = new F32(slots * hw); this.mv = new F32(256 * slots * hw);
    this.valid = new F32(slots); this.n = 0; this.obj = new F32(16 * 257); this.since = 0;
  }
  async raw(img, given, first, deep) {
    const { W, H, w, h, slots, hw } = this;
    const all = {
      image: T(img, [1, 3, H, W]), given: T(given || (this.zero ||= new F32(W * H)), [1, 1, H, W]), use_given: S1(given ? 1 : 0), first: S1(first), deep: S1(deep),
      mk: T(this.mk, [1, 64, slots, h, w]), ms: T(this.ms, [1, 1, slots, h, w]), mv: T(this.mv, [1, 256, slots, h, w]), valid: T(this.valid, [slots]),
      obj: T(this.obj, [1, 16, 257]), sens: T(this.sens, [1, 256, h, w]), last_mask: T(this.lm, [1, 1, H, W]), last_feat: T(this.lf, [1, 256, h, w]), last_val: T(this.lv, [1, 256, h, w]),
    };
    const feed = {}; for (const k in all) if (this.names.has(k)) feed[k] = all[k];
    this.lastFeed = feed;
    const o = await this.s.run(feed), g = k => new F32(o[k].data);
    this.lm = g('alpha'); this.lv = g('val'); this.sens = g('sens_out'); if (o.feat) this.lf = g('feat');
    return { key: g('key'), shr: g('shr'), ob: g('ob') };
  }
  store(o) {
    const i = this.n === 0 ? 0 : 1 + (this.n - 1) % (this.slots - 1), { hw, slots } = this;
    const put = (dst, src, c) => { for (let k = 0; k < c; k++) dst.set(src.subarray(k * hw, (k + 1) * hw), (k * slots + i) * hw); };
    put(this.mk, o.key, 64); put(this.ms, o.shr, 1); put(this.mv, this.lv, 256);
    this.valid[i] = 1; this.n++; this.since = 0;
    for (let k = 0; k < this.obj.length; k++) this.obj[k] += o.ob[k];
  }
  async start(img, mask) {
    const { hw, W, H } = this;
    this.reset(); this.sens = new F32(256 * hw); this.lm = new F32(W * H); this.lf = new F32(256 * hw); this.lv = new F32(256 * hw);
    this.store(await this.raw(img, mask, 0, 1));
    return this.lm;
  }
  copy() { const c = new Tracker(this.ts, this.W, this.H); for (const k of ['mk', 'ms', 'mv', 'valid', 'obj', 'sens', 'lm', 'lf', 'lv']) c[k] = this[k].slice(); c.n = this.n; c.since = this.since; return c; }
  async peek(img) { // look for the subject in an unrelated picture without disturbing what is remembered
    const k = { lm: this.lm, lv: this.lv, sens: this.sens, lf: this.lf }, { hw, W, H } = this;
    this.lm = new F32(W * H); this.lv = new F32(256 * hw); this.sens = new F32(256 * hw); this.lf = new F32(256 * hw); await this.raw(img, null, 0, 0); const a = this.lm; Object.assign(this, k); return a;
  }
  async step(img) {
    this.since++; const deep = this.since >= 5 ? 1 : 0;
    const o = await this.raw(img, null, 0, deep); if (deep) this.store(o);
    return this.lm;
  }
}

// ---------- project ----------
let P = null; // {dir, n, fps, fw, fh, W, H, raw(fd), alpha(fd), done:Uint8Array, keys:Map}
let cancel = false;
const pad = i => String(i + 1).padStart(5, '0');
function closeProject() {
  if (!P) return; for (const f of [P.raw, P.alpha]) try { fs.closeSync(f); } catch {}
  try { fs.rmSync(P.dir, { recursive: true, force: true }); } catch {} P = null;
}
const even = v => Math.max(2, Math.round(v / 2) * 2);
// an iPhone photo (HEIC), turned into a PNG
async function heic({ src, dest }) {
  const lib = await require('./heic/libheif.js')({ wasmBinary: fs.readFileSync(path.join(__dirname, 'heic', 'libheif.wasm')) }), L = new lib.HeifDecoder().decode(fs.readFileSync(src)), im = L?.[0]; if (!im) throw new Error('That photo could not be read.'); const w = im.get_width(), h = im.get_height();
  const px = await new Promise((r, j) => im.display({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }, d => d ? r(d.data) : j(new Error('That photo could not be read.')))); for (const q of L) q.free?.();
  const p = ff(['-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0', '-frames:v', '1', '-vf', "scale='min(2400,iw)':'min(2400,ih)':force_original_aspect_ratio=decrease", dest], { input: true }); await write(p.p.stdin, Buffer.from(px.buffer, px.byteOffset, px.length)); p.p.stdin.end(); await p.done; return dest;
}
const STILL = 12; // a cutout from a photo is this many equal frames, one second long
async function preparePhoto({ file, w, h, clear }) { // one frame. With "clear" the picture is see-through around the subject already, so it comes in cut out
  closeProject(); cancel = false; const dir = fs.mkdtempSync(path.join(cfg.temp, 'job-')), k = Math.min(1, 1920 / Math.max(w, h)), fw = even(w * k), fh = even(h * k), a = Math.min(720 / Math.min(fw, fh), 1536 / Math.max(fw, fh)), W = Math.max(256, Math.round(fw * a / 16) * 16), H = Math.max(256, Math.round(fh * a / 16) * 16);
  try {
    await ff(['-y', '-i', file, '-filter_complex', `[0:v:0]format=rgba,split=3[a][b][c];[a]format=rgb24,scale=${fw}:${fh}:flags=lanczos,setsar=1[f];[b]format=rgb24,scale=${W}:${H}:flags=area,setsar=1[r];[c]alphaextract,scale=${W}:${H}:flags=area,setsar=1,format=gray[m]`, '-map', '[f]', '-frames:v', '1', '-q:v', '2', '-pix_fmt', 'yuvj444p', path.join(dir, 'f00001.jpg'), '-map', '[r]', '-frames:v', '1', '-f', 'rawvideo', path.join(dir, 'ai.rgb'), '-map', '[m]', '-frames:v', '1', '-f', 'rawvideo', path.join(dir, 'a.tmp')]).done;
    fresh({ dir, n: 1, fps: STILL, fw, fh, W, H, kind: 'track', flat: !!clear, still: true }); P.cuts = findCuts(); P.audio = false; if (clear) { saveAlpha(0, F32.from(fs.readFileSync(path.join(dir, 'a.tmp')), v => v / 255)); }
  } catch (e) { if (P?.dir !== dir) fs.rmSync(dir, { recursive: true, force: true }); throw e; } finally { fs.rmSync(path.join(dir, 'a.tmp'), { force: true }); }
  return { n: 1, fps: STILL, fw, fh, W, H, dir, still: true, flat: P.flat, cuts: [], audio: false, done: P.done, marks: [], kind: 'track', picks: [], ui: {}, shots: shots() };
}
async function prepare({ file, from, to, w, h, fps, quality }) {
  closeProject(); cancel = false;
  const dir = fs.mkdtempSync(path.join(cfg.temp, 'job-')), len = Math.min(60, to - from), rate = Math.min(30, fps || 25);
  const maxLong = quality === 'high' ? 1920 : 1280, k = Math.min(1, maxLong / Math.max(w, h)), fw = even(w * k), fh = even(h * k);
  const short = { fast: 384, normal: 512, high: 720 }[quality] || 512, a = Math.min(short / Math.min(fw, fh), 1536 / Math.max(fw, fh));
  const W = Math.max(256, Math.round(fw * a / 16) * 16), H = Math.max(256, Math.round(fh * a / 16) * 16);
  const total = Math.max(1, Math.round(len * rate)), rawFile = path.join(dir, 'ai.rgb');
  const { done } = ff(['-y', '-ss', String(from), '-t', String(len), '-i', file, '-filter_complex',
    `[0:v:0]fps=${rate},split[a][b];[a]scale=${fw}:${fh}:flags=lanczos,setsar=1[f];[b]scale=${W}:${H}:flags=area,setsar=1,format=rgb24[r]`,
    '-map', '[f]', '-q:v', '2', '-pix_fmt', 'yuvj444p', path.join(dir, 'f%05d.jpg'), '-map', '[r]', '-f', 'rawvideo', rawFile],
    { onErr: s => { const m = /frame=\s*(\d+)/.exec(s); if (m) send({ ev: 'progress', stage: 'prepare', done: +m[1], total }); } });
  try { await done; } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  const jpgs = fs.readdirSync(dir).filter(f => f.endsWith('.jpg')).length, n = Math.min(jpgs, Math.floor(fs.statSync(rawFile).size / (W * H * 3)));
  if (!n) throw new Error('No frames could be read from that part of the video.');
  const af = path.join(dir, 'alpha.gray'), alpha = fs.openSync(af, 'w+'); fs.ftruncateSync(alpha, n * W * H);
  P = { dir, n, fps: rate, fw, fh, W, H, raw: fs.openSync(rawFile, 'r'), alpha, done: new Uint8Array(n), keys: new Map() };
  embFrame = -1; P.cuts = findCuts();
  const audio = await takeSound(file, dir, ['-ss', String(from), '-t', String(len)], n / rate);
  return { n, fps: rate, fw, fh, W, H, dir, cuts: P.cuts, audio };
}
// a new shot starts where the whole picture changes at once
function findCuts() {
  const { W, H, n } = P, gw = 32, gh = 18, g = []; for (let i = 0; i < n; i++) { const b = readRGB(i), v = new F32(gw * gh * 3); for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let r = 0, q = 0, l = 0; for (let k = 0; k < 9; k++) { const p = ((((y + (k / 3 | 0) / 3 + .17) * H / gh) | 0) * W + (((x + (k % 3) / 3 + .17) * W / gw) | 0)) * 3; r += b[p]; q += b[p + 1]; l += b[p + 2]; } const o = (y * gw + x) * 3; v[o] = r / 9; v[o + 1] = q / 9; v[o + 2] = l / 9; } g.push(v); }
  const d = g.map((v, i) => { if (!i) return 0; let s = 0; for (let k = 0; k < v.length; k++) s += Math.abs(v[k] - g[i - 1][k]); return s / v.length; }), cuts = [];
  const lum = g.map(v => { const l = new F32(gw * gh); for (let k = 0; k < l.length; k++) l[k] = v[k * 3] * .3 + v[k * 3 + 1] * .59 + v[k * 3 + 2] * .11; return l; });
  P.lum = lum;
  const match = P.match = (A, B) => { let best = -1; for (let dy = -2; dy <= 2; dy++) for (let dx = -3; dx <= 3; dx++) { let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0, c = 0; for (let y = Math.max(0, dy); y < Math.min(gh, gh + dy); y++) for (let x = Math.max(0, dx); x < Math.min(gw, gw + dx); x++) { const p = A[y * gw + x], q = B[(y - dy) * gw + x - dx]; sa += p; sb += q; aa += p * p; bb += q * q; ab += p * q; c++; } const v = (ab - sa * sb / c) / Math.sqrt((aa - sa * sa / c) * (bb - sb * sb / c) + 1e-3); if (v > best) best = v; } return best; };
  for (let i = 1; i < n; i++) { // the picture no longer lines up with the one before, even allowing for a moving camera
    if (d[i] < 8) continue; const m = match(lum[i - 1], lum[i]), near = []; for (let k = Math.max(1, i - 6); k <= Math.min(n - 1, i + 6); k++) if (k !== i) near.push(d[k]); near.sort((a, b) => a - b);
    if ((m < .5 || (m < .72 && d[i] > 11 && d[i] > (near[near.length >> 1] || 0) * 4 + 8)) && (!cuts.length || i - cuts[cuts.length - 1] > 2)) cuts.push(i);
  }
  return cuts;
}
const shotOf = i => { const s = [0, ...P.cuts, P.n]; let k = 0; while (s[k + 1] <= i) k++; return [s[k], s[k + 1]]; };
async function takeSound(file, dir, range, secs) { // quietly returns false when there is none
  const f = path.join(dir, 'sound.flac'); try { await ff(['-y', ...range, '-i', file, '-vn', '-map', '0:a:0', '-af', 'aresample=48000:async=1:first_pts=0,apad', '-ac', '2', '-t', secs.toFixed(4), '-c:a', 'flac', '-sample_fmt', 's16', f]).done; return P.audio = fs.statSync(f).size > 500; } catch { fs.rmSync(f, { force: true }); return P.audio = false; }
}
// ---------- saved projects: everything needed to carry on editing, without the original video ----------
const fresh = o => { const af = path.join(o.dir, 'alpha.gray'), alpha = fs.openSync(af, 'w+'); fs.ftruncateSync(alpha, o.n * o.W * o.H); P = { done: new Uint8Array(o.n), keys: new Map(), ...o, raw: fs.openSync(path.join(o.dir, 'ai.rgb'), 'r'), alpha }; embFrame = -1; };
const jpg = i => `f${pad(i)}.jpg`;
async function saveProject({ dest, ui, picks = [] }) {
  if (!P) throw new Error('There is nothing open to save.');
  const tmp = dest + '.new', old = dest + '.old'; fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
  for (let i = 0; i < P.n; i++) fs.copyFileSync(path.join(P.dir, jpg(i)), path.join(tmp, jpg(i)));
  const gz = zlib.createGzip({ level: 4 }), w = fs.createWriteStream(path.join(tmp, 'alpha.gz')), end = new Promise((r, j) => { w.on('finish', r); w.on('error', j); gz.on('error', j); }); gz.pipe(w);
  for (let i = 0; i < P.n; i++) { if (!gz.write(readAlpha(i))) await new Promise(r => gz.once('drain', r)); } gz.end(); await end;
  if (P.audio) fs.copyFileSync(path.join(P.dir, 'sound.flac'), path.join(tmp, 'sound.flac'));
  const keys = [...P.keys.keys()]; keys.forEach(k => fs.writeFileSync(path.join(tmp, `key${k}.gz`), zlib.gzipSync(Buffer.from(P.keys.get(k)))));
  for (const q of picks) fs.writeFileSync(path.join(tmp, `pick${q.frame}.gz`), zlib.gzipSync(Buffer.from(q.mask)));
  const { n, fps, fw, fh, W, H, kind, flat, still } = P;
  fs.writeFileSync(path.join(tmp, 'project.json'), JSON.stringify({ format: 1, n, fps, fw, fh, W, H, kind, flat, still, cuts: P.cuts, keys, done: [...P.done], ui, picks: picks.map(q => q.frame) }));
  fs.rmSync(old, { recursive: true, force: true }); if (fs.existsSync(dest)) fs.renameSync(dest, old); fs.renameSync(tmp, dest); fs.rmSync(old, { recursive: true, force: true });
}
async function loadProject({ from }) {
  const bad = new Error('That project can’t be opened. It may be damaged or only partly copied.'); let j;
  try { j = JSON.parse(fs.readFileSync(path.join(from, 'project.json'), 'utf8')); } catch { throw bad; }
  if (j.format > 1) throw new Error('That project was made with a newer Cutloose. Update this one to open it.');
  const ok = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi; if (!ok(j.n, 1, 4000) || !ok(j.W, 64, 4096) || !ok(j.H, 64, 4096) || j.W % 16 || j.H % 16 || !ok(j.fw, 2, 8192) || !ok(j.fh, 2, 8192) || !(j.fps > 0 && j.fps < 200)) throw bad;
  const { n, W, H, fw, fh, fps } = j, dir = fs.mkdtempSync(path.join(cfg.temp, 'job-'));
  try {
    for (let i = 0; i < n; i++) fs.copyFileSync(path.join(from, jpg(i)), path.join(dir, jpg(i)));
    await ff(['-y', '-framerate', '25', '-i', path.join(dir, 'f%05d.jpg'), '-vf', `scale=${W}:${H}:flags=area,format=rgb24`, '-f', 'rawvideo', path.join(dir, 'ai.rgb')], { onErr: s => { const m = /frame=\s*(\d+)/.exec(s); if (m) send({ ev: 'progress', stage: 'prepare', done: +m[1], total: n }); } }).done;
    if (fs.statSync(path.join(dir, 'ai.rgb')).size < n * W * H * 3) throw bad;
    await require('stream/promises').pipeline(fs.createReadStream(path.join(from, 'alpha.gz')), zlib.createGunzip(), fs.createWriteStream(path.join(dir, 'a.tmp')));
    if (fs.statSync(path.join(dir, 'a.tmp')).size !== n * W * H) throw bad;
    const mask = f => { const m = new Uint8Array(zlib.gunzipSync(fs.readFileSync(path.join(from, f)), { maxOutputLength: W * H + 1 })); if (m.length !== W * H) throw bad; return m; };
    const keys = new Map((j.keys || []).filter(k => ok(k, 0, n - 1)).map(k => [k, mask(`key${k}.gz`)])), picks = (j.picks || []).filter(k => ok(k, 0, n - 1)).map(k => ({ frame: k, mask: mask(`pick${k}.gz`) }));
    closeProject(); fresh({ dir, n, fps, fw, fh, W, H, kind: j.kind === 'matte' ? 'matte' : 'track', flat: !!j.flat, still: n === 1 && !!j.still });
    fs.closeSync(P.alpha); fs.renameSync(path.join(dir, 'a.tmp'), path.join(dir, 'alpha.gray')); P.alpha = fs.openSync(path.join(dir, 'alpha.gray'), 'r+'); P.keys = keys; P.done = Uint8Array.from({ length: n }, (_, i) => j.done?.[i] ? 1 : 0); P.cuts = Array.isArray(j.cuts) ? j.cuts.filter(c => ok(c, 1, n - 1)) : findCuts(); P.audio = false; if (fs.existsSync(path.join(from, 'sound.flac'))) { fs.copyFileSync(path.join(from, 'sound.flac'), path.join(dir, 'sound.flac')); P.audio = true; }
    return { n, fps, fw, fh, W, H, dir, done: P.done, marks: [...keys.keys()], kind: P.kind, ui: j.ui || {}, picks, flat: P.flat, still: P.still, cuts: P.cuts, audio: P.audio, shots: shots() };
  } catch (x) { if (P?.dir !== dir) fs.rmSync(dir, { recursive: true, force: true }); throw x.code === 'ENOENT' || /gzip|zlib|header|deflate/i.test(x.message) ? bad : x; }
}
// cutouts from before projects existed: rebuild an editable one from the finished clip
async function fromClip({ src, w, h, fps, frames }) {
  const dir = fs.mkdtempSync(path.join(cfg.temp, 'job-')), k = Math.min(1, 720 / Math.min(w, h), 1536 / Math.max(w, h)), W = Math.max(256, Math.round(w * k / 16) * 16), H = Math.max(256, Math.round(h * k / 16) * 16), a = path.join(dir, 'a.tmp');
  try {
    await ff(['-y', '-c:v', 'libvpx-vp9', '-i', src, '-filter_complex', `[0:v]format=yuva444p,split=3[x][y][z];[x]format=yuv444p,scale=${w}:${h},setsar=1[f];[y]format=yuv444p,scale=${W}:${H}:flags=area,setsar=1,format=rgb24[r];[z]alphaextract,scale=${W}:${H}:flags=area:in_range=full:out_range=full,setsar=1,format=gray[m]`,
      '-map', '[f]', '-fps_mode', 'passthrough', '-q:v', '2', '-pix_fmt', 'yuvj444p', path.join(dir, 'f%05d.jpg'), '-map', '[r]', '-fps_mode', 'passthrough', '-f', 'rawvideo', path.join(dir, 'ai.rgb'), '-map', '[m]', '-fps_mode', 'passthrough', '-f', 'rawvideo', a],
      { onErr: s => { const m = /frame=\s*(\d+)/.exec(s); if (m) send({ ev: 'progress', stage: 'prepare', done: +m[1], total: frames || 1 }); } }).done;
    const n = Math.min(fs.readdirSync(dir).filter(f => f.endsWith('.jpg')).length, Math.floor(fs.statSync(a).size / (W * H))); if (!n) throw new Error('That cutout could not be read.');
    closeProject(); fresh({ dir, n, fps, fw: w, fh: h, W, H, kind: 'track', flat: true }); fs.closeSync(P.alpha); fs.renameSync(a, path.join(dir, 'alpha.gray')); P.alpha = fs.openSync(path.join(dir, 'alpha.gray'), 'r+'); P.done.fill(1); P.cuts = []; await takeSound(src, dir, [], n / fps);
    return { n, fps, fw: w, fh: h, W, H, dir, done: P.done, marks: [], kind: 'track', ui: {}, picks: [], flat: true, cuts: [], audio: P.audio, shots: shots() };
  } catch (x) { if (P?.dir !== dir) fs.rmSync(dir, { recursive: true, force: true }); throw x; }
}
// one-file version of a project folder: "CUTLOOSEPROJECT1", then name length, name, size, bytes for each part
const MARK = Buffer.from('CUTLOOSEPROJECT1');
async function saveFile({ file, ui, picks }) {
  const d = path.join(cfg.temp, 'pack-' + Date.now()); try {
    await saveProject({ dest: d, ui, picks }); const out = fs.openSync(file + '.part', 'w');
    try { fs.writeSync(out, MARK); for (const f of fs.readdirSync(d)) { const b = fs.readFileSync(path.join(d, f)), h = Buffer.alloc(10); h.writeUInt16LE(f.length, 0); h.writeBigUInt64LE(BigInt(b.length), 2); fs.writeSync(out, h); fs.writeSync(out, f); fs.writeSync(out, b); } } finally { fs.closeSync(out); }
    fs.renameSync(file + '.part', file);
  } finally { fs.rmSync(d, { recursive: true, force: true }); fs.rmSync(file + '.part', { force: true }); }
}
async function openFile({ file }) {
  const d = fs.mkdtempSync(path.join(cfg.temp, 'unpack-')), fd = fs.openSync(file, 'r'), bad = () => new Error('That isn’t a complete Cutloose project file.');
  try {
    const size = fs.fstatSync(fd).size, m = Buffer.alloc(16); fs.readSync(fd, m, 0, 16, 0); if (!m.equals(MARK)) throw bad(); let at = 16;
    while (at < size) { const h = Buffer.alloc(10); if (fs.readSync(fd, h, 0, 10, at) !== 10) throw bad(); const nl = h.readUInt16LE(0), len = Number(h.readBigUInt64LE(2)); at += 10; if (!nl || nl > 40 || at + nl + len > size) throw bad(); const nb = Buffer.alloc(nl), b = Buffer.allocUnsafe(len); fs.readSync(fd, nb, 0, nl, at); at += nl; if (len && fs.readSync(fd, b, 0, len, at) !== len) throw bad(); at += len; const nm = nb.toString('latin1'); if (!/^(f\d{5}\.jpg|key\d+\.gz|alpha\.gz|pick\d+\.gz|sound\.flac|project\.json)$/.test(nm)) throw bad(); fs.writeFileSync(path.join(d, nm), b); }
    return await loadProject({ from: d });
  } finally { fs.closeSync(fd); fs.rmSync(d, { recursive: true, force: true }); }
}
async function still({ dest }) { // library picture for something not finished yet
  let i = P.done.indexOf(1); if (i < 0) i = 0; await ff(['-y', '-i', path.join(P.dir, jpg(i)), '-vf', "scale=-2:'min(360,ih)'", dest]).done;
}
// ---------- hand fixes, all undoable ----------
const writeAlpha = (i, a) => fs.writeSync(P.alpha, a, 0, a.length, i * a.length);
function change(list) { // list: [[frame, new alpha]]
  if (!list.length) return { frames: [], undo: P.undo?.length || 0 }; (P.undo ||= []).push(list.map(([i]) => [i, zlib.deflateSync(readAlpha(i), { level: 1 }), P.done[i]])); if (P.undo.length > 40) P.undo.shift();
  for (const [i, a] of list) { writeAlpha(i, a); P.done[i] = 1; } P.stamp = (P.stamp || 0) + 1; return { frames: list.map(([i]) => i), undo: P.undo.length };
}
function undoEdit() { const u = P.undo?.pop(); if (!u) return { frames: [], undo: 0 }; for (const [i, z, d] of u) { writeAlpha(i, zlib.inflateSync(z)); P.done[i] = d; } for (const [k, m] of u.keys || []) P.keys.set(k, m); P.stamp = (P.stamp || 0) + 1; return { frames: u.map(q => q[0]), undo: P.undo.length, shots: shots(), marks: [...P.keys.keys()] }; }
function setAlpha({ frame, mask }) { // hand edit of a single frame; untouched pixels keep their soft edge
  if (!P) return; const a = readAlpha(frame); for (let i = 0; i < a.length; i++) if (!P.done[frame] || (a[i] > 127 ? 1 : 0) !== mask[i]) a[i] = mask[i] * 255; return change([[frame, a]]);
}
const reach = (frame, scope) => { const [a, b] = shotOf(frame); return scope === 'shot' ? [a, b] : scope === 'near' ? [Math.max(a, frame - 5), Math.min(b, frame + 6)] : [frame, frame + 1]; };
function brush({ frame, stroke, value, scope }) { const [a, b] = reach(frame, scope), out = []; for (let i = a; i < b; i++) { const q = readAlpha(i); let hit = false; for (let k = 0; k < q.length; k++) if (stroke[k] && q[k] !== value * 255) { q[k] = value * 255; hit = true; } if (hit || i === frame) out.push([i, q]); } return change(out); }
function pieces(a, W, H, th = 40) {
  const lab = new Int32Array(W * H), st = new Int32Array(W * H), size = [0];
  for (let i = 0; i < a.length; i++) if (a[i] > th && !lab[i]) { const id = size.length; let sp = 0, n = 0; lab[i] = id; st[sp++] = i; while (sp) { const p = st[--sp], x = p % W; n++; if (x && !lab[p - 1] && a[p - 1] > th) { lab[p - 1] = id; st[sp++] = p - 1; } if (x < W - 1 && !lab[p + 1] && a[p + 1] > th) { lab[p + 1] = id; st[sp++] = p + 1; } if (p >= W && !lab[p - W] && a[p - W] > th) { lab[p - W] = id; st[sp++] = p - W; } if (p + W < a.length && !lab[p + W] && a[p + W] > th) { lab[p + W] = id; st[sp++] = p + W; } } size.push(n); }
  return { lab, size };
}
function dropPieces(a, L, kill, W) { // remove pieces and the faint halo around them, but never eat into a neighbour
  let edge = []; for (let i = 0; i < a.length; i++) if (L.lab[i] && kill.has(L.lab[i])) { a[i] = 0; edge.push(i); }
  const seen = new Uint8Array(a.length); for (let r = 0; r < 5; r++) { const nx = []; for (const p of edge) for (const q of [p - 1, p + 1, p - W, p + W]) if (q >= 0 && q < a.length && !L.lab[q] && !seen[q] && a[q]) { seen[q] = 1; nx.push(q); } edge = nx; for (const q of nx) a[q] = 0; } return a;
}
function deletePiece({ frame, x, y, scope }) { // the piece under the pointer, followed through the neighbouring frames if asked
  const { W, H } = P, a = readAlpha(frame), L = pieces(a, W, H), cx = Math.floor(x * W), cy = Math.floor(y * H); let id = 0, best = 1e9;
  for (let dy = -10; dy <= 10; dy++) for (let dx = -10; dx <= 10; dx++) { const X = cx + dx, Y = cy + dy; if (X < 0 || Y < 0 || X >= W || Y >= H) continue; const l = L.lab[Y * W + X], d = dx * dx + dy * dy; if (l && d < best) { best = d; id = l; } }
  if (!id) return { frames: [], undo: P.undo?.length || 0 }; const [lo, hi] = reach(frame, scope), out = [[frame, dropPieces(a, L, new Set([id]), W)]], first = new Uint8Array(W * H); for (let i = 0; i < first.length; i++) if (L.lab[i] === id) first[i] = 1;
  for (const st of [1, -1]) { let was = first, area = L.size[id]; for (let i = frame + st; i >= lo && i < hi; i += st) { const q = readAlpha(i), M = pieces(q, W, H), over = new Map(); for (let k = 0; k < q.length; k++) if (was[k] && M.lab[k]) over.set(M.lab[k], (over.get(M.lab[k]) || 0) + 1); const kill = new Set([...over].filter(([l]) => M.size[l] < area * 2.5 + 60).map(([l]) => l)); if (!kill.size) break; area = [...kill].reduce((s, l) => s + M.size[l], 0); was = new Uint8Array(W * H); for (let k = 0; k < q.length; k++) if (kill.has(M.lab[k])) was[k] = 1; out.push([i, dropPieces(q, M, kill, W)]); } }
  return change(out);
}
function tidy({ strong }) { // pieces are linked through time, so a flicker goes but a real, lasting part stays
  const { W, H } = P, now = new Map(); for (const { a, b } of shots()) { const G = follow(a, b, f => pieces(readAlpha(f), W, H)), top = Math.max(0, ...G.map(g => g.vol)); for (const g of G) if (g.vol < top * (strong ? .2 : .03)) for (const [f, ks] of g.frames) now.set(f, [...(now.get(f) || []), ...ks]); }
  return change([...now].map(([f, ks]) => { const a = readAlpha(f); return [f, dropPieces(a, pieces(a, W, H), new Set(ks), W)]; }));
}
// ---- automatic scan: everything that looks left over, grouped through time
function follow(a, b, getLab) { // links labelled pieces from frame to frame; returns groups [{frames: Map(frame -> [labels]), vol}]
  const par = [], vol = [], where = [], find = i => { while (par[i] !== i) i = par[i] = par[par[i]]; return i; }; let prev = null;
  for (let f = a; f < b; f++) { const M = getLab(f), base = par.length; for (let k = 1; k < M.size.length; k++) { par.push(par.length); vol.push(M.size[k]); where.push([f, k, M.size[k]]); }
    if (prev) { const link = new Map(); for (let k = 0; k < M.lab.length; k++) if (M.lab[k] && prev.lab[k]) { const key = M.lab[k] * 65536 + prev.lab[k]; link.set(key, (link.get(key) || 0) + 1); } for (const [key, c] of link) { const l = Math.floor(key / 65536), m = key % 65536, x = M.size[l], y = prev.size[m]; if (c > Math.min(x, y) * .15 && Math.max(x, y) < Math.min(x, y) * 8) { const p = find(base + l - 1), q = find(prev.base + m - 1); if (p !== q) { par[p] = q; vol[q] += vol[p]; } } } }
    prev = { lab: M.lab, size: M.size, base }; }
  const G = new Map(); where.forEach(([f, k, z], i) => { const r = find(i); if (!G.has(r)) G.set(r, { frames: new Map(), vol: vol[r], peak: [0, f] }); const g = G.get(r); if (!g.frames.has(f)) g.frames.set(f, []); g.frames.get(f).push(k); if (z > g.peak[0]) g.peak = [z, f]; }); return [...G.values()];
}
const visible = () => P.flat ? 12 : P.kind === 'track' ? 84 : 34; // fainter than this never reaches the finished picture
function hazy(a, W, H) { // see-through patches that are wider than any soft edge
  const n = W * H, lo = visible(), ind = new F32(n), m = new F32(n), t = new F32(n); for (let i = 0; i < n; i++) ind[i] = a[i] > lo && a[i] < 200 ? 1 : 0; box(ind, W, H, 5, m, t); const core = new Uint8Array(n); for (let i = 0; i < n; i++) if (m[i] > .93) core[i] = 255; const L = pieces(core, W, H);
  let edge = []; for (let i = 0; i < n; i++) if (L.lab[i]) edge.push(i); for (let r = 0; r < 8; r++) { const nx = []; for (const p of edge) { const x = p % W; for (const q of [x ? p - 1 : -1, x < W - 1 ? p + 1 : -1, p - W, p + W]) if (q >= 0 && q < n && ind[q] && !L.lab[q]) { L.lab[q] = L.lab[p]; L.size[L.lab[p]]++; nx.push(q); } } edge = nx; } return L;
}
const seedsOf = (g, getLab) => { const out = new Map(); for (const [f, ks] of g.frames) { const L = getLab(f), want = new Set(ks), s = []; for (let i = 0; i < L.lab.length && want.size; i++) if (want.has(L.lab[i])) { s.push(i); want.delete(L.lab[i]); } out.set(f, s); } return out; };
function scan() {
  const { W, H, n } = P, out = [], S = f => pieces(readAlpha(f), W, H, visible()), Z = f => hazy(readAlpha(f), W, H), tiny = Math.max(14, W * H * .00009), areas = Array.from({ length: n }, (_, f) => { const a = readAlpha(f); let s = 0; for (let k = 0; k < a.length; k += 3) s += a[k] > 90; return s * 3; }), mid = v => v.sort((p, q) => p - q)[v.length >> 1];
  for (const { a, b, seen } of shots()) { if (!seen) continue;
    const like = P.like?.[a]; if (like != null && like < .8) out.push({ type: 'shot', from: a, to: b - 1, best: Math.min(b - 1, a + 1), weight: 9 });
    const G = follow(a, b, S), top = Math.max(0, ...G.map(g => g.vol));
    for (const g of G) if (g.vol < top * .2 && g.peak[0] >= tiny) { const F = [...g.frames.keys()].sort((x, y) => x - y); out.push({ type: 'spot', from: F[0], to: F[F.length - 1], best: g.peak[1], size: g.peak[0], weight: g.vol / top * 5, seeds: seedsOf(g, S) }); }
    for (const g of follow(a, b, Z)) if (g.peak[0] >= Math.max(260, W * H * .0014)) { const F = [...g.frames.keys()].sort((x, y) => x - y); out.push({ type: 'haze', from: F[0], to: F[F.length - 1], best: g.peak[1], size: g.peak[0], weight: g.vol / (top || 1), seeds: seedsOf(g, Z) }); }
    if (b - a > 8) { let run = []; const end = () => { if (run.length && run.length <= 4) out.push({ type: 'frame', from: run[0], to: run[run.length - 1], best: run[0], weight: 4 }); run = []; }; for (let f = a; f < b; f++) { const near = []; for (let k = Math.max(a, f - 7); k <= Math.min(b - 1, f + 7); k++) if (Math.abs(k - f) > 1) near.push(areas[k]); const m = mid(near); if (areas[f] > 0 && m > 60 && Math.abs(areas[f] - m) > m * .3) run.push(f); else end(); } end(); }
  }
  // flickers of the same kind, close together in time and place, become one item to decide on
  const at = (s, f) => { const p = s.seeds.get(f)[0]; return [p % W, p / W | 0]; }, all = out.splice(0), merged = [];
  for (const s of all.sort((x, y) => x.from - y.from)) { const m = s.seeds && [...merged].reverse().find(o => { if (o.type !== s.type || s.from - o.to > 6 || s.from < o.from || shotOf(o.from)[0] !== shotOf(s.from)[0]) return false; const f0 = [...o.seeds.keys()].filter(f => f <= s.from).pop() ?? o.to, [x, y] = at(o, f0), [u, v] = at(s, s.from); return Math.hypot(x - u, y - v) < W * .16; });
    if (!m) { merged.push(s); continue; } for (const [f, l] of s.seeds) m.seeds.set(f, [...(m.seeds.get(f) || []), ...l]); m.to = Math.max(m.to, s.to); m.weight += s.weight; if (s.size > m.size) { m.size = s.size; m.best = s.best; } }
  out.push(...merged); out.sort((x, y) => y.weight - x.weight); P.scan = out.slice(0, 80).sort((x, y) => (x.type === 'shot' ? 0 : 1) - (y.type === 'shot' ? 0 : 1) || x.from - y.from); return P.scan.map((s, id) => ({ id, type: s.type, from: s.from, to: s.to, best: s.best }));
}
const labelsFor = (s, a) => s.type === 'haze' ? hazy(a, P.W, P.H) : pieces(a, P.W, P.H, visible());
function issueMask({ id, frame }) { const s = P.scan?.[id]; if (!s) return null; const a = readAlpha(frame); if (!s.seeds) return s.type === 'frame' && (frame < s.from || frame > s.to) ? null : a.map(v => v > 60 ? 1 : 0); const seeds = s.seeds.get(frame); if (!seeds) return null; const L = labelsFor(s, a), ks = new Set(seeds.map(p => L.lab[p]).filter(Boolean)), m = new Uint8Array(a.length); for (let i = 0; i < m.length; i++) if (ks.has(L.lab[i])) m[i] = 1; return m; }
function fixIssues({ ids, how }) { // how: 'delete' or 'solid'. One undo step, however many are fixed
  const now = new Map(), get = f => { if (!now.has(f)) now.set(f, readAlpha(f)); return now.get(f); }, drops = [];
  for (const id of ids) { const s = P.scan?.[id]; if (!s) continue; if (s.type === 'frame') { for (let f = s.from; f <= s.to; f++) drops.push(f); continue; } if (s.type === 'shot') { for (let f = s.from; f <= s.to; f++) get(f).fill(0); continue; }
    for (const [f, seeds] of s.seeds) { const a = get(f), L = labelsFor(s, a), ks = new Set(seeds.map(p => L.lab[p]).filter(Boolean)); if (!ks.size) continue; if (s.type === 'spot') dropPieces(a, L, ks, P.W); else for (let i = 0; i < a.length; i++) if (ks.has(L.lab[i])) a[i] = how === 'solid' ? 255 : 0; } }
  const r = change([...now]), gone = P.scan.map((s, id) => [s, id]).filter(([s]) => s.seeds && ![...s.seeds].some(([f, l]) => { const a = readAlpha(f); return l.some(p => a[p] > 20); })).map(q => q[1]);
  return { ...r, drops, gone, shots: shots() };
}
function problems() { // frames worth a look: the shape jumps, or a loose bit appears
  const { W, H, n } = P, w = W >> 2, h = H >> 2, info = [], out = [];
  for (let f = 0; f < n; f++) { const a = readAlpha(f), s = Buffer.alloc(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) s[y * w + x] = Math.max(a[(y * 4 + 1) * W + x * 4 + 1], a[(y * 4 + 2) * W + x * 4 + 2]); const L = pieces(s, w, h, 90), z = L.size.slice(1).sort((p, q) => q - p); info.push({ s, area: z.reduce((p, q) => p + q, 0), loose: z.filter(q => q >= Math.max(6, (z[0] || 0) * .004) && q < (z[0] || 0) * .4).length, top: z[0] || 0 }); }
  const mid = v => v.sort((p, q) => p - q)[v.length >> 1];
  for (const { a, b } of shots()) for (let f = a; f < b; f++) { const near = []; for (let k = Math.max(a, f - 6); k <= Math.min(b - 1, f + 6); k++) if (k !== f) near.push(info[k]); if (!near.length) continue; const me = info[f], m = mid(near.map(q => q.area)); let why = '';
    if (me.area < 6) { if (m > 30) why = 'gone'; } else if (Math.abs(me.area - m) > m * .22 + 8) why = 'jump'; else if (me.loose > mid(near.map(q => q.loose))) why = 'spot'; if (why) out.push({ i: f, why }); }
  return out;
}
function readRGB(i) { const b = Buffer.allocUnsafe(P.W * P.H * 3); fs.readSync(P.raw, b, 0, b.length, i * b.length); return b; }
function readAlpha(i) { const b = Buffer.allocUnsafe(P.W * P.H); fs.readSync(P.alpha, b, 0, b.length, i * b.length); return b; }
function toCHW(b, out) { const n = b.length / 3; out ||= new F32(n * 3); for (let i = 0, j = 0; i < n; i++) { out[i] = b[j++] / 255; out[i + n] = b[j++] / 255; out[i + 2 * n] = b[j++] / 255; } return out; }
function addAlpha(i, a) { const b = readAlpha(i); for (let k = 0; k < a.length; k++) { const v = Math.min(255, a[k] * 255 + .5) | 0; if (v > b[k]) b[k] = v; } fs.writeSync(P.alpha, b, 0, b.length, i * b.length); }
function saveAlpha(i, a) { const b = Buffer.allocUnsafe(a.length); for (let k = 0; k < a.length; k++) b[k] = Math.max(0, Math.min(255, a[k] * 255 + .5)); fs.writeSync(P.alpha, b, 0, b.length, i * b.length); P.done[i] = 1; }

// click / box -> mask
let embFrame = -1, emb = null;
async function embed(i) {
  if (embFrame === i) return;
  const { W, H } = P, src = readRGB(i), N = 1024, x = new F32(3 * N * N);
  for (let y = 0; y < N; y++) {
    const sy = Math.max(0, Math.min(H - 1, (y + .5) * H / N - .5)), y0 = sy | 0, y1 = Math.min(H - 1, y0 + 1), fy = sy - y0;
    for (let xx = 0; xx < N; xx++) {
      const sx = Math.max(0, Math.min(W - 1, (xx + .5) * W / N - .5)), x0 = sx | 0, x1 = Math.min(W - 1, x0 + 1), fx = sx - x0;
      const a = (y0 * W + x0) * 3, b = (y0 * W + x1) * 3, c = (y1 * W + x0) * 3, d = (y1 * W + x1) * 3, o = y * N + xx;
      for (let k = 0; k < 3; k++) x[o + k * N * N] = ((src[a + k] * (1 - fx) + src[b + k] * fx) * (1 - fy) + (src[c + k] * (1 - fx) + src[d + k] * fx) * fy) / 255;
    }
  }
  emb = await (await cpuSession('pick_enc')).run({ x: T(x, [1, 3, N, N]) }); embFrame = i;
}
// pts: [{x,y,l}] normalised; l 1=yes 0=no 2/3=box corners
async function pick({ frame, pts, all }) {
  await embed(frame);
  const { W, H } = P, s = await cpuSession('pick_dec'), box = pts.some(p => p.l >= 2), p2 = [...pts, { x: 0, y: 0, l: -1 }];
  const run = (mask) => s.run({ emb: emb.emb, h0: emb.h0, h1: emb.h1, pts: T(F32.from(p2.flatMap(p => p.l < 0 ? [0, 0] : [p.x * 1024, p.y * 1024])), [1, p2.length, 2]), lab: T(F32.from(p2.map(p => p.l)), [1, p2.length]), mask: T(mask || new F32(65536), [1, 1, 256, 256]), has: S1(mask ? 1 : 0) });
  let o = await run(); const M = 65536, iou = [...o.iou.data];
  let picks;
  if (pts.length > 1 || box) {
    // several hints: refine once using the first answer
    let b = box && pts.length === 2 ? 0 : 1 + iou.slice(1).indexOf(Math.max(...iou.slice(1)));
    o = await run(new F32(o.masks.data.subarray(b * M, (b + 1) * M)).map(v => Math.max(-32, Math.min(32, v))));
    picks = [0]; if (all) { const f = o; o = await run(); picks = [0, 1, 2, 3]; const m = new F32(4 * M); m.set(o.masks.data); m.set(f.masks.data.subarray(0, M), 0); o = { masks: { data: m }, iou: { data: F32.from([f.iou.data[0], o.iou.data[1], o.iou.data[2], o.iou.data[3]]) } }; }
  } else picks = [1, 2, 3];
  let out = picks.map(k => {
    const l = o.masks.data.subarray(k * M, (k + 1) * M), m = new Uint8Array(W * H); let area = 0;
    for (let y = 0; y < H; y++) {
      const sy = Math.max(0, Math.min(255, (y + .5) * 256 / H - .5)), y0 = sy | 0, y1 = Math.min(255, y0 + 1), fy = sy - y0;
      for (let x = 0; x < W; x++) {
        const sx = Math.max(0, Math.min(255, (x + .5) * 256 / W - .5)), x0 = sx | 0, x1 = Math.min(255, x0 + 1), fx = sx - x0;
        const v = (l[y0 * 256 + x0] * (1 - fx) + l[y0 * 256 + x1] * fx) * (1 - fy) + (l[y1 * 256 + x0] * (1 - fx) + l[y1 * 256 + x1] * fx) * fy;
        if (v > 0) { m[y * W + x] = 1; area++; }
      }
    }
    return { mask: m, area, score: o.iou.data[k] };
  }).filter(q => q.area > 0).sort((a, b) => a.area - b.area);
  // drop near-duplicates so "smaller / bigger" always changes something
  out = out.filter((q, i) => !i || q.area > out[i - 1].area * 1.12);
  let best = 0; out.forEach((q, i) => { if (q.score > out[best].score) best = i; });
  return { options: out.map(q => q.mask), best, scores: out.map(q => q.score) };
}

// follow the selection through the clip, one camera shot at a time
const seenIn = (a, b) => { for (let i = a; i < b; i += Math.max(1, (b - a) >> 3)) { const q = readAlpha(i); let s = 0; for (let k = 0; k < q.length; k += 5) s += q[k] > 128; if (s > 12) return true; } return false; };
const shots = () => { const s = [0, ...P.cuts, P.n]; return s.slice(0, -1).map((a, i) => ({ a, b: s[i + 1], seen: P.done[a] ? seenIn(a, s[i + 1]) : null })); };
function blobs(al, W, H) { // confident pieces, largest first
  const lab = new Int32Array(W * H), st = new Int32Array(W * H), out = [];
  for (let i = 0; i < al.length; i++) if (al[i] > .5 && !lab[i]) { let sp = 0; const px = []; lab[i] = out.length + 1; st[sp++] = i; while (sp) { const p = st[--sp], x = p % W; px.push(p); for (const q of [x ? p - 1 : -1, x < W - 1 ? p + 1 : -1, p - W, p + W]) if (q >= 0 && q < al.length && al[q] > .5 && !lab[q]) { lab[q] = out.length + 1; st[sp++] = q; } } out.push(px); }
  return out.sort((a, b) => b.length - a.length);
}
// things picked that don't touch are followed separately, so losing one never costs you the other
function split(mask) {
  const { W, H } = P, b = blobs(F32.from(mask), W, H), big = b[0]?.length || 0, main = b.filter(q => q.length > big * .04 && q.length > 150); if (main.length < 2 || main.length > 5) return [mask];
  const out = main.map(q => { const m = new Uint8Array(W * H); for (const p of q) m[p] = 1; return m; }), mid = main.map(q => { let x = 0, y = 0; for (const p of q) { x += p % W; y += p / W | 0; } return [x / q.length, y / q.length]; });
  for (const q of b) if (!main.includes(q)) { const x = q[0] % W, y = q[0] / W | 0; let k = 0; mid.forEach((c, i) => { if (Math.hypot(c[0] - x, c[1] - y) < Math.hypot(mid[k][0] - x, mid[k][1] - y)) k = i; }); for (const p of q) out[k][p] = 1; } return out;
}
// flat, cartoon-like art gives speckled selections: smooth them, close pinholes, drop crumbs
function solid(m) {
  const { W, H } = P, n = W * H, f = F32.from(m), a = new F32(n), t = new F32(n); box(f, W, H, 3, a, t); const s = new Uint8Array(n); let area = 0, diff = 0; for (let i = 0; i < n; i++) { s[i] = a[i] > .42 ? 1 : 0; area += s[i]; diff += s[i] !== m[i]; }
  const keepB = blobs(F32.from(s), W, H), big = keepB[0]?.length || 0; for (const q of keepB) if (q.length < big * .06) for (const p of q) s[p] = 0; fillHoles(s, .03, 1); return { mask: s, rough: diff / (area || 1) };
}
function fillHoles(s, share, any) { // closed gaps inside the subject: always the tiny ones, and with "any" everything up to that share of it
  const { W, H } = P, inv = new Uint8Array(s.length); let area = 0; for (let i = 0; i < s.length; i++) { inv[i] = s[i] ? 0 : 255; area += s[i] ? 1 : 0; } const L = pieces(inv, W, H), open = new Set(); for (let x = 0; x < W; x++) { open.add(L.lab[x]); open.add(L.lab[(H - 1) * W + x]); } for (let y = 0; y < H; y++) { open.add(L.lab[y * W]); open.add(L.lab[y * W + W - 1]); }
  const todo = new Set(); for (let k = 1; k < L.size.length; k++) if (!open.has(k) && L.size[k] < area * share) todo.add(k); if (!todo.size) return null;
  if (!any) { const r = Math.max(2, Math.round(H / 170)), f = new F32(s.length), m = new F32(s.length), t = new F32(s.length); for (let i = 0; i < f.length; i++) f[i] = todo.has(L.lab[i]) ? 1 : 0; box(f, W, H, r, m, t); const fat = new Set(); for (let i = 0; i < f.length; i++) if (f[i] && m[i] > .97) fat.add(L.lab[i]); for (const k of fat) if (L.size[k] > area * .006) todo.delete(k); } // wide gaps (an arm on a hip) are real
  const hit = []; for (let i = 0; i < s.length; i++) if (todo.has(L.lab[i])) { s[i] = 1; hit.push(i); } return hit.length ? hit : null;
}
function patch(al) { // thin holes from drawn lines, eyebrows, straps
  const { W } = P, s = new Uint8Array(al.length); for (let i = 0; i < s.length; i++) s[i] = al[i] > .5 ? 1 : 0; const hit = fillHoles(s, .012); if (!hit) return al; const o = new F32(al); for (const p of hit) { o[p] = 1; for (const q of [p - 1, p + 1, p - W, p + W]) if (q >= 0 && q < o.length && s[q] && o[q] < .97) o[q] = .97; } return o;
}
const boxOf = px => { const { W } = P; let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1; for (const p of px) { const x = p % W, y = p / W | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return [x0, y0, x1, y1]; };
const onPixels = m => { const o = []; for (let i = 0; i < m.length; i++) if (m[i]) o.push(i); return o; };
// a tracker's idea of the subject in a new shot, turned into a full selection by weighing up several candidates
async function relock(ref, i, img, least = .35) {
  const { W, H } = P, al = await ref.t.peek(img), B0 = blobs(al, W, H), min = W * H * .0015; if (!B0.length || B0[0].length < min) return null;
  const mask = new Uint8Array(W * H), [rx0, ry0, rx1, ry1] = boxOf(onPixels(ref.mask)), tall = (ry1 - ry0 + 1) / (rx1 - rx0 + 1); let used = 0;
  for (const px of B0.filter(b => b.length > min && b.length > B0[0].length * least).slice(0, 8)) {
    if (px.reduce((s, p) => s + mask[p], 0) > px.length * .6) continue;
    const own = new Uint8Array(W * H); for (const p of px) own[p] = 1; // the points furthest inside the piece
    const deep = new F32(W * H), tmp = new F32(W * H); box(F32.from(own), W, H, Math.max(3, Math.round(Math.sqrt(px.length) / 6)), deep, tmp); const top = px.reduce((m, p) => deep[p] > deep[m] ? p : m, px[0]), [x0, y0, x1, y1] = boxOf(px);
    const near = f => { const y = y0 + (y1 - y0) * f; return px.reduce((m, p) => { const v = deep[p] - Math.abs((p / W | 0) - y) / (y1 - y0 + 1) * 2; return v > m[0] ? [v, p] : m; }, [-9, top])[1]; };
    const pts = [...new Set([top, near(.25), near(.75)])].map(p => ({ x: (p % W + .5) / W, y: ((p / W | 0) + .5) / H, l: 1 })), h = (x1 - x0 + 1) * tall, box4 = (a, b) => [{ x: Math.max(0, x0 - 3) / W, y: Math.max(0, a) / H, l: 2 }, { x: Math.min(W - 1, x1 + 3) / W, y: Math.min(H - 1, b) / H, l: 3 }];
    const asks = [pts, box4(y0 - 3, y1 + 3), [...box4(y0 - 3, y1 + 3), ...pts.slice(0, 1)]]; if (h > (y1 - y0) * 1.12) asks.push(box4(y0 - 3, y0 + h), box4(y1 - h, y1 + 3)); // only the head was recognised: look for the rest of the body too
    let best = solid(own), sc = alike(ref.look, colours(i, best.mask)) * 2 + .3 - best.rough;
    for (const q of asks) { const r = await pick({ frame: i, pts: q, all: true }); r.options.forEach((o, k) => { const c = solid(o); let inside = 0, area = 0; for (const p of px) inside += c.mask[p]; for (const v of c.mask) area += v; const cover = inside / px.length; if (cover < .6 || area > px.length * 9 && area > W * H * .5) return; const s = alike(ref.look, colours(i, c.mask)) * 2 + cover * .5 + r.scores[k] * .3 - c.rough + Math.min(.1, area / (W * H)); if (s > sc) { sc = s; best = c; } }); }
    for (let p = 0; p < mask.length; p++) if (best.mask[p]) mask[p] = 1; used++;
  }
  return used ? mask : null;
}
// how alike two cutouts are in colour, 0 to 1
function colours(i, mask) { const b = readRGB(i), h = new F32(512), { W, H } = P; let n = 0; for (let p = 0; p < W * H; p++) if (mask[p]) { h[(b[p * 3] >> 5) * 64 + (b[p * 3 + 1] >> 5) * 8 + (b[p * 3 + 2] >> 5)]++; n++; } const s = new F32(512); for (let r = 0; r < 8; r++) for (let g = 0; g < 8; g++) for (let l = 0; l < 8; l++) { const v = h[r * 64 + g * 8 + l] / (n || 1); if (v) for (const [x, y, z, w] of [[0, 0, 0, .4], [1, 0, 0, .1], [-1, 0, 0, .1], [0, 1, 0, .1], [0, -1, 0, .1], [0, 0, 1, .1], [0, 0, -1, .1]]) { const R = Math.min(7, Math.max(0, r + x)), G = Math.min(7, Math.max(0, g + y)), B = Math.min(7, Math.max(0, l + z)); s[R * 64 + G * 8 + B] += v * w; } } return s; }
const alike = (a, b) => { let s = 0; for (let i = 0; i < 512; i++) s += Math.sqrt(a[i] * b[i]); return s; };
// when several things were picked, the small ones must survive a camera cut too
const smallest = mask => { const b = blobs(F32.from(mask), P.W, P.H), big = b[0]?.length || 1, r = b.filter(q => q.length > big * .04 && q.length > 150).map(q => q.length / big); return Math.max(.04, Math.min(.35, Math.min(1, ...r) * .5)); };
const sample = a => { if (a.length < 5000) return a; const k = Math.ceil(a.length / 5000); return a.filter((_, i) => i % k === 0); };
async function track({ keys, from, dir, kind, redo }) {
  // dir 'both': the whole clip. 'fwd' / 'back': from this frame to the end / start of its shot
  cancel = false; const { W, H, n } = P; P.kind = kind; const inShot = (k, [a, b]) => k >= a && k < b, here = shotOf(from);
  if (redo) { for (const k of [...P.keys.keys()]) if (inShot(k, here)) P.keys.delete(k); P.done.fill(0); }
  for (const k of keys) P.keys.set(k.frame, k.mask);
  const img = new F32(W * H * 3), t0 = Date.now(), all = [0, ...P.cuts, n].slice(0, -1).map((a, i, s) => [a, s[i + 1] ?? n]); let done = 0, total = 0, ts, auto = [];
  const tick = i => { done++; send({ ev: 'progress', stage: 'track', frame: i, done: Math.min(done, total), total, where: ts.where, secs: (Date.now() - t0) / 1000 }); };
  const patch2 = patch, touched = new Set();
  const load = i => toCHW(readRGB(i), img);
  const begin = async (i, mask) => { const t = new Tracker(ts, W, H), a = await t.start(load(i), F32.from(mask)); await checkCard(ts, t.lastFeed); return [t, a]; };
  const run = async (i, mask, end, st, more) => { // from i up to, not including, end
    const put = (f, a) => { touched.add(f); (more ? addAlpha : saveAlpha)(f, patch(a)); }; let [t, al] = await begin(i, mask); put(i, al); tick(i); for (let k = i + st; k !== end; k += st) { if (cancel) return t; al = await t.step(load(k)); if (ts.checks < 2) await checkCard(ts, t.lastFeed); put(k, al); tick(k); } return t;
  };
  const runAll = async (i, mask, end, st) => { const L = split(mask), T = []; total += Math.abs(end - i) * (L.length - 1); for (let q = 0; q < L.length; q++) { if (cancel) return T; T.push({ t: await run(i, L[q], end, st, q > 0), mask: L[q], at: i }); } return T; };
  const go = async () => {
    done = 0; auto = []; const marks = () => [...P.keys.keys()].sort((a, b) => a - b);
    if (dir !== 'both') { const m = marks(), stop = dir === 'fwd' ? Math.min(here[1], m.find(k => k > from) ?? n) : Math.max(here[0] - 1, m.filter(k => k < from).pop() ?? -1); total = Math.abs(stop - from); await runAll(from, P.keys.get(from), stop, dir === 'fwd' ? 1 : -1); return; }
    total = n; const refs = [], rest = [];
    P.like = {}; const views = [];
    for (const s of all) { const m = marks().filter(k => inShot(k, s)); if (!m.length) { rest.push(s); continue; } let T; for (let j = 0; j < m.length; j++) { if (cancel) return; const r = await runAll(m[j], P.keys.get(m[j]), m[j + 1] ?? s[1], 1); T ||= r; } if (m[0] > s[0] && !cancel) { total++; await runAll(m[0], P.keys.get(m[0]), s[0] - 1, -1); } const T2 = T.map(o => ({ t: o.t, mask: o.mask, look: colours(o.at, o.mask) })); refs.push({ at: s[0], T: T2 }); views.push({ end: s[1] - 1, T: T2.map(o => o.t.copy()), set: T2 }); }
    for (const s of rest) { // shots nobody picked in: look for the same things again
      if (cancel) return; const ref = refs.reduce((x, y) => Math.abs(y.at - s[0]) < Math.abs(x.at - s[0]) ? y : x), len = s[1] - s[0], tries = [...new Set([0, 1, 3, 6, 12, 24, len >> 1, len * 3 >> 2].filter(k => k < len))]; let found = 0; total += len * (ref.T.length - 1);
      const same = views.map(v => [P.match(P.lum[v.end], P.lum[s[0]]), v]).filter(q => q[0] > .8).sort((x, y) => y[0] - x[0])[0]?.[1]; // the camera is back where it was: simply carry on
      if (same) { log('same view again', s[0], 'as', same.end); let any = false; const ends = []; for (let q = 0; q < same.T.length; q++) { const t = same.T[q].copy(); t.ts = ts; t.s = ts.s; for (let i = s[0]; i < s[1]; i++) { if (cancel) return; const al = patch2(await t.step(load(i))); (q ? addAlpha : saveAlpha)(i, al); touched.add(i); tick(i); if (!any && al.some(v => v > .6)) any = true; } ends.push(t); } if (any) { P.like[s[0]] = 1; views.push({ end: s[1] - 1, T: ends, set: same.set }); auto.push(s[0]); continue; } done -= len * same.T.length; }
      const fresh2 = []; for (const o of ref.T) { let hit = null;
        for (const k of tries) { if (cancel) return; const m = await relock(o, s[0] + k, load(s[0] + k).slice()), like = m ? alike(o.look, colours(s[0] + k, m)) : 0; if (m) log('new shot', s[0] + k, 'likeness', like.toFixed(3)); if (m && like > .5) { hit = [s[0] + k, m]; P.like[s[0]] = Math.min(P.like[s[0]] ?? 1, like); break; } }
        if (!hit) { done += len; continue; } const more = found > 0; if (!more) { const z = new F32(W * H); for (let i = s[0]; i < s[1]; i++) saveAlpha(i, z); } found++; auto.push(hit[0]);
        fresh2.push({ t: await run(hit[0], hit[1], s[1], 1, true), o }); if (hit[0] > s[0] && !cancel) { total++; await run(hit[0], hit[1], s[0] - 1, -1, true); } }
      if (fresh2.length === ref.T.length && !cancel) views.push({ end: s[1] - 1, T: fresh2.map(f => f.t), set: fresh2.map(f => f.o) });
      if (!found) { const z = new F32(W * H); for (let i = s[0]; i < s[1]; i++) saveAlpha(i, z); }
    }
  };
  for (;;) {
    ts = await trackerSession('track', W, H); touched.clear();
    try { await go(); break; } catch (e) {
      if (ts.eng === 'cpu') throw e; log('card failed while working', ts.key, e); failed.add(ts.eng); await dropSession(); const route = (ROUTES[settings.device] || ROUTES.gpu0).find(canTry);
      if (route === 'cpu') send({ ev: 'note', text: 'The graphics card isn’t working for this, so the processor is doing it. Slower, same result. Try “Test my graphics card” in Settings and send me what it says.' });
    }
  }
  if (kind === 'matte' && !cancel) await finer([...touched].sort((a, b) => a - b));
  if (!cancel) log('done', ts.key, n + ' frames', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  P.undo = [];
  return { cancelled: cancel, missing: P.done.reduce((s, d) => s + !d, 0), where: ts.where, auto, shots: shots(), marks: [...P.keys.keys()] };
}
// second pass for hair and fur: look closely at the subject in every frame and redraw only its edge
async function finer(list) {
  const { W, H } = P, N = 1024, M = N * N, x = new F32(3 * M), t0 = Date.now(), mean = [.485, .456, .406], dev = [.229, .224, .225], tmp = new F32(W * H), near = new F32(W * H), m = new F32(W * H); let done = 0;
  for (const i of list) {
    if (cancel) return; const al = readAlpha(i); let x0 = W, x1 = -1, y0 = H, y1 = -1; for (let y = 0, p = 0; y < H; y++) for (let q = 0; q < W; q++, p++) { m[p] = al[p] / 255; if (al[p] > 110) { if (q < x0) x0 = q; if (q > x1) x1 = q; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
    if (x1 - x0 > 6 && y1 - y0 > 6) {
      const pad = Math.max(12, Math.max(x1 - x0, y1 - y0) * .12), w = Math.max(x1 - x0 + 2 * pad, (y1 - y0 + 2 * pad) * .6), h = Math.max(y1 - y0 + 2 * pad, w * .6), X = (x0 + x1 + 1) / 2 - w / 2, Y = (y0 + y1 + 1) / 2 - h / 2, src = readRGB(i);
      for (let y = 0; y < N; y++) { const v = Math.max(0, Math.min(H - 1.001, Y + (y + .5) * h / N - .5)), b = v | 0, fy = v - b; for (let q = 0; q < N; q++) { const u = Math.max(0, Math.min(W - 1.001, X + (q + .5) * w / N - .5)), a = u | 0, fx = u - a, s = (b * W + a) * 3, o = y * N + q; for (let c = 0; c < 3; c++) x[o + c * M] = (((src[s + c] * (1 - fx) + src[s + 3 + c] * fx) * (1 - fy) + (src[s + W * 3 + c] * (1 - fx) + src[s + W * 3 + 3 + c] * fx) * fy) / 255 - mean[c]) / dev[c]; } }
      let r, ts; for (;;) { ts = await trackerSession('fur', N, N); try { const feed = { image: T(x, [1, 3, N, N]) }; r = (await ts.s.run(feed)).alpha.data; await checkCard(ts, feed); break; } catch (e) { if (ts.eng === 'cpu') throw e; log('card failed on edges', ts.key, e); failed.add('fur,' + ts.eng); await dropSession(); } }
      const e = new F32(W * H), kx = N / w, ky = N / h, sx = Math.max(1, Math.round(kx)), sy = Math.max(1, Math.round(ky)); let both = 0, one = 0;
      for (let y = Math.max(0, Math.ceil(Y)); y < Math.min(H, Y + h - 1); y++) for (let q = Math.max(0, Math.ceil(X)); q < Math.min(W, X + w - 1); q++) { let s = 0, c = 0; const bx = (q - X) * kx | 0, by = (y - Y) * ky | 0; for (let j = 0; j < sy; j++) for (let k = 0; k < sx; k++) { const u = bx + k, v = by + j; if (u < N && v < N) { s += r[v * N + u]; c++; } } const p = y * W + q; e[p] = c ? s / c : 0; if (m[p] > .5) { one++; if (e[p] > .5) both++; } }
      if (both > one * .5) { // the edge finder agrees on what the subject is. Away from the tracked outline the tracker decides
        const R = Math.max(3, Math.round(Math.sqrt(one) * .035)); box(m, W, H, R, near, tmp); const mm = box(m, W, H, 3, new F32(W * H), tmp), em = box(e, W, H, 3, new F32(W * H), tmp); const st = (a, b, v) => { v = Math.max(0, Math.min(1, (v - a) / (b - a))); return v * v * (3 - 2 * v); };
        for (let p = 0; p < al.length; p++) { const d = near[p]; if (d < .004) { al[p] = 0; continue; } const other = st(.6, .9, em[p]); al[p] = Math.max(e[p] * (st(.004, .14, d) * (1 - other) + st(.38, .6, mm[p]) * other), st(.72, .97, d) * m[p]) * 255 + .5; } // solid stuff just outside the outline is something else touching it writeAlpha(i, al);
      }
      if (done < 1 || done === list.length - 1) log('edges', ts.key, ((Date.now() - t0) / 1000 / (done + 1)).toFixed(2) + 's a frame', (both / (one || 1)).toFixed(2));
    }
    done++; send({ ev: 'progress', stage: 'edges', frame: i, done, total: list.length, where: trackSess?.where || '', secs: (Date.now() - t0) / 1000 });
  }
}
function startOver() { fs.ftruncateSync(P.alpha, 0); fs.ftruncateSync(P.alpha, P.n * P.W * P.H); P.done.fill(0); P.keys.clear(); P.stamp = (P.stamp || 0) + 1; P.undo = []; return true; }
function clearShot({ frame }) { const [a, b] = shotOf(frame), z = Buffer.alloc(P.W * P.H), L = [], K = []; for (let i = a; i < b; i++) { L.push([i, z]); if (P.keys.has(i)) K.push([i, P.keys.get(i)]); P.keys.delete(i); } const r = change(L); P.undo[P.undo.length - 1].keys = K; return { shots: shots(), marks: [...P.keys.keys()], a, b, undo: r.undo }; }

// ---------- compositing ----------
function box(src, W, H, r, out, tmp) { // running-sum mean filter with edge clamp
  for (let y = 0; y < H; y++) { const o = y * W; let s = 0; for (let x = -r; x <= r; x++) s += src[o + Math.min(W - 1, Math.max(0, x))]; for (let x = 0; x < W; x++) { tmp[o + x] = s; s += src[o + Math.min(W - 1, x + r + 1)] - src[o + Math.max(0, x - r)]; } }
  const k = 1 / ((2 * r + 1) ** 2), sum = new Float64Array(W);
  for (let y = -r; y <= r; y++) { const o = Math.min(H - 1, Math.max(0, y)) * W; for (let x = 0; x < W; x++) sum[x] += tmp[o + x]; }
  for (let y = 0; y < H; y++) { const o = y * W, a = Math.min(H - 1, y + r + 1) * W, b = Math.max(0, y - r) * W; for (let x = 0; x < W; x++) { out[o + x] = sum[x] * k; sum[x] += tmp[a + x] - tmp[b + x]; } }
  return out;
}
function cleanSpecks(a, W, H) { // drop stray islands that aren't part of the main pieces
  const lab = new Int32Array(W * H), st = new Int32Array(W * H), areas = [0]; let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] > 26 && !lab[i]) {
    lab[i] = ++n; let sp = 0, c = 0; st[sp++] = i;
    while (sp) { const p = st[--sp], x = p % W; c += a[p]; for (const q of [x ? p - 1 : -1, x < W - 1 ? p + 1 : -1, p - W, p + W]) if (q >= 0 && q < a.length && a[q] > 26 && !lab[q]) { lab[q] = n; st[sp++] = q; } }
    areas[n] = c;
  }
  const big = Math.max(...areas); for (let i = 0; i < a.length; i++) if (lab[i] ? areas[lab[i]] < big * .02 : a[i] > 0) a[i] = 0;
  return a;
}
function measure(clean) { // per-frame box + small fingerprint for loop finding
  const { W, H, n } = P, info = [];
  for (let i = 0; i < n; i++) {
    const a = readAlpha(i); if (clean) cleanSpecks(a, W, H);
    let x0 = W, x1 = -1, y0 = H, y1 = -1, sx = 0, s = 0;
    for (let y = 0, p = 0; y < H; y++) for (let x = 0; x < W; x++, p++) if (a[p] > 40) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; s += a[p]; sx += x * a[p]; }
    info.push(s ? { x0, x1, y0, y1, cx: sx / s, by: y1, a } : null); if (s) { info[i].fp = fingerprint(readRGB(i), a, W, H); delete info[i].a; }
  }
  return info;
}
const FP = 28;
function fingerprint(rgb, a, W, H) {
  const f = new F32(FP * FP * 2), c = new F32(FP * FP);
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) { const q = (y * FP / H | 0) * FP + (x * FP / W | 0), p = y * W + x, al = a[p] / 255; c[q]++; f[q] += al; f[q + FP * FP] += al * (rgb[p * 3] * .3 + rgb[p * 3 + 1] * .59 + rgb[p * 3 + 2] * .11) / 255; }
  for (let q = 0; q < FP * FP; q++) { f[q] /= c[q] || 1; f[q + FP * FP] /= c[q] || 1; } return f;
}
function findLoop(info, fps, offs) {
  const n = info.length, min = Math.max(6, Math.min(n - 2, Math.round(Math.max(1.2 * fps, n * .3)))), sub = Math.max(1, Math.ceil(n / 500));
  const D = (i, j) => { const a = info[i]?.fp, b = info[j]?.fp; if (!a || !b) return 9; let s = 0; for (let k = 0; k < a.length; k++) s += Math.abs(a[k] - b[k]); return s; };
  let best = { cost: Infinity, i: 0, j: n }, all = 0, cnt = 0;
  for (let i = 0; i < n - min; i += sub) for (let j = i + min; j < n; j += sub) {
    let c = D(i, j); if (c < best.cost * 1.5) c = (c * 2 + D(Math.max(0, i - 2), Math.max(0, j - 2)) + D(Math.min(n - 1, i + 2), Math.min(n - 1, j + 2))) / 4;
    all += c; cnt++; const adj = c * (1.15 - .15 * (j - i) / n); if (adj < best.cost) best = { cost: adj, i, j };
  }
  return { ...best, quality: cnt ? best.cost / (all / cnt) : 1 };
}
const outFrame = ({ k }) => stage && k >= 0 && k < stage.count ? { w: stage.cw, h: stage.ch, px: new Uint8Array(stage.one(k)) } : null; // exactly what ends up in the file
let stage = null; // last composite kept for exports
async function render(o) {
  cancel = false; const { W, H, n, fw, fh, fps, dir } = P;
  send({ ev: 'progress', stage: 'measure', done: 0, total: 1 });
  const key = o.clean ? 'c' : 'r'; P.info ||= {}; const stamp = P.stamp || 0; if (P.info.stamp !== stamp) P.info = { stamp };
  const info = P.info[key] ||= measure(o.clean); if (!info.some(Boolean)) throw new Error('Nothing is cut out yet.');
  // hold in place
  const kx = fw / W, ky = fh / H, off = Array.from({ length: n }, () => [0, 0]);
  if (o.hold) {
    const fill = k => { const v = info.map(f => f ? f[k] : null); let l = v.find(q => q != null); for (let i = 0; i < n; i++) v[i] == null ? v[i] = l : l = v[i]; return v; };
    const smooth = v => v.map((_, i) => { let s = 0, w = 0; for (let d = -24; d <= 24; d++) { const [lo, hi] = shotOf(i), j = Math.min(hi - 1, Math.max(lo, i + d)), g = Math.exp(-d * d / 128); s += v[j] * g; w += g; } return s / w; });
    const cx = smooth(fill('cx')), by = smooth(fill('by')); for (let i = 0; i < n; i++) off[i] = [Math.round((cx[0] - cx[i]) * kx), Math.round((by[0] - by[i]) * ky)];
  }
  // which frames, in which order
  const vis = info.map((f, i) => f ? i : -1).filter(i => i >= 0), first = vis[0], lastv = vis[vis.length - 1], oneShot = shotOf(first)[1] > lastv && vis.length === lastv - first + 1;
  let a = first, b = lastv + 1, fade = 0, loop = null, bounce = o.loop === 'bounce';
  if (o.loop === 'auto' && oneShot && b - a > 12) { // a blend only ever happens inside one unbroken shot
    loop = findLoop(info.slice(a, b), fps); if (loop.quality > .5) { bounce = !o.sound; loop = bounce ? loop : null; } else { const s = a, e1 = b; b = s + loop.j; a = s + loop.i; fade = Math.min(8, Math.floor((b - a) / 4), Math.max(a - s, e1 - b)); if (a - s < fade) fade = Math.min(fade, e1 - b) ; }
  }
  const pre = fade && a - fade >= first, need0 = pre ? a - fade : a, need1 = fade && !pre ? b + fade : b;
  // crop
  let X0 = 1e9, Y0 = 1e9, X1 = -1e9, Y1 = -1e9;
  for (let i = need0; i < need1; i++) if (info[i]) { const f = info[i], [ox, oy] = off[i]; X0 = Math.min(X0, f.x0 * kx + ox); X1 = Math.max(X1, (f.x1 + 1) * kx + ox); Y0 = Math.min(Y0, f.y0 * ky + oy); Y1 = Math.max(Y1, (f.y1 + 1) * ky + oy); }
  if (X1 < X0) throw new Error('Nothing is cut out in this part of the clip.');
  X0 = Math.floor(X0) - 4; Y0 = Math.floor(Y0) - 4; let cw = Math.ceil(X1) + 4 - X0, ch = Math.ceil(Y1) + 2 - Y0; cw += cw & 1; ch += ch & 1;
  const cf = path.join(dir, 'comp.rgba'), out = fs.openSync(cf, 'w+'), size = cw * ch * 4, total = need1 - need0;
  // decode full-size frames in order
  const FB = fw * fh * 3; let cur = Buffer.allocUnsafe(FB), fill = 0, idx = need0, chain = Promise.resolve(), fail = null;
  const dec = ff(['-start_number', String(need0 + 1), '-framerate', '25', '-i', path.join(dir, 'f%05d.jpg'), '-frames:v', String(total), '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
    onOut: d => { let p = 0; while (p < d.length) { const m = Math.min(FB - fill, d.length - p); d.copy(cur, fill, p, p + m); fill += m; p += m; if (fill === FB) { const i = idx++; try { if (!cancel) { fs.writeSync(out, composeFrame(cur, i, o, off[i], X0, Y0, cw, ch), 0, size, (i - need0) * size); send({ ev: 'progress', stage: 'compose', done: i - need0 + 1, total }); } } catch (e) { fail = e; } fill = 0; } } }
  });
  await dec.done; if (fail) throw fail; if (cancel) { fs.closeSync(out); return { cancelled: true }; }
  // assemble
  const get = i => { const q = Buffer.allocUnsafe(size); fs.readSync(out, q, 0, size, (i - need0) * size); return q; };
  const mix = (A, B, t) => { for (let p = 0; p < size; p += 4) { const x = A[p + 3] * (1 - t), y = B[p + 3] * t, s = x + y; if (s > 0) { A[p] = (A[p] * x + B[p] * y) / s; A[p + 1] = (A[p + 1] * x + B[p + 1] * y) / s; A[p + 2] = (A[p + 2] * x + B[p + 2] * y) / s; } A[p + 3] = s; } return A; };
  const L = b - a; let seq = [];
  for (let k = 0; k < L; k++) {
    if (fade && pre && k >= L - fade) seq.push([a + k, a - (L - k), (k - (L - fade) + 1) / (fade + 1)]);
    else if (fade && !pre && k < fade) seq.push([b + k, a + k, (k + 1) / (fade + 1)]);
    else if (info[a + k]) seq.push([a + k]); // parts with nothing cut out are skipped
  }
  if (bounce) for (let k = seq.length - 2; k > 0; k--) seq.push([seq[k][0], null, 0, true]);
  const drop = new Set(o.drops || []), kept = seq.filter(q => !drop.has(q[0])); if (kept.length) seq = kept; if (P.still) seq = Array.from({ length: STILL }, () => [0]);
  const pcm = P.audio ? await sound(seq, dir, fps) : null;
  const frames = async function* () { for (const [i, j, t] of seq) { let f = get(i); if (j != null) f = mix(f, get(j), t); if (o.flip) flipH(f, cw, ch); yield f; } };
  if (stage) try { fs.closeSync(stage.fd); } catch {}
  stage = { fd: out, frames, cw, ch, fps, count: seq.length, pcm, one: k => { const [i, j, t] = seq[k]; let f = get(i); if (j != null) f = mix(f, get(j), t); if (o.flip) flipH(f, cw, ch); return f; } };
  const webm = path.join(dir, 'result.webm');
  await encode('webm', webm, (d, t) => send({ ev: 'progress', stage: 'encode', done: d, total: t }));
  // still for the library
  const q = get(seq[Math.floor(seq.length / 3)][0]); if (o.flip) flipH(q, cw, ch);
  const th = ff(['-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${cw}x${ch}`, '-i', 'pipe:0', '-frames:v', '1', '-vf', `scale=-2:'min(360,ih)'`, path.join(dir, 'thumb.png')], { input: true }); await write(th.p.stdin, q); th.p.stdin.end(); await th.done;
  return { webm, thumb: path.join(dir, 'thumb.png'), w: cw, h: ch, fps, frames: seq.length, loop: bounce ? 'bounce' : loop ? 'seamless' : 'whole', autoBounce: bounce && o.loop === 'auto', audio: !!pcm, seq: seq.map(q => q[0]), skipped: n - vis.length, cuts: !oneShot };
}
async function sound(seq, dir, fps) { // the same pieces, blends and order as the picture
  const R = 48000, parts = []; await ff(['-i', path.join(dir, 'sound.flac'), '-f', 's16le', '-ac', '2', '-ar', String(R), 'pipe:1'], { onOut: d => parts.push(d) }).done;
  const all = Buffer.concat(parts), src = new Int16Array(all.buffer.slice(all.byteOffset, all.byteOffset + (all.length & ~3))), at = i => Math.round(i * R / fps), total = at(seq.length), out = new Int16Array(total * 2), S = i => src[i] || 0;
  seq.forEach(([i, j, t, back], k) => { const o = at(k), m = at(k + 1) - o, t1 = j != null ? (seq[k + 1]?.[2] && seq[k + 1][1] === j + 1 ? seq[k + 1][2] : t > .5 ? 1 : t) : 0;
    for (let x = 0; x < m; x++) for (let c = 0; c < 2; c++) { let v = S((at(i) + (back ? m - 1 - x : x)) * 2 + c); if (j != null) { const w = t + (t1 - t) * x / m; v = v * Math.cos(w * Math.PI / 2) + S((at(j) + x) * 2 + c) * Math.sin(w * Math.PI / 2); } out[(o + x) * 2 + c] = Math.max(-32768, Math.min(32767, v)); }
    if (k && seq[k - 1][0] + 1 !== i && !back && j == null) for (let x = 0; x < 240 && x < m; x++) for (let c = 0; c < 2; c++) out[(o + x) * 2 + c] *= x / 240; });
  for (let x = 0; x < Math.min(240, total); x++) for (let c = 0; c < 2; c++) { if (!(seq[0][1] != null || seq[seq.length - 1][1] != null)) { out[x * 2 + c] *= x / 240; out[(total - 1 - x) * 2 + c] *= x / 240; } }
  const f = path.join(dir, 'loop.pcm'); fs.writeFileSync(f, Buffer.from(out.buffer)); return f;
}
function flipH(f, w, h) { const u = new Uint32Array(f.buffer, f.byteOffset % 4 ? 0 : f.byteOffset, w * h); if (f.byteOffset % 4) { for (let y = 0; y < h; y++) for (let x = 0; x < w >> 1; x++) for (let k = 0; k < 4; k++) { const a = (y * w + x) * 4 + k, b = (y * w + w - 1 - x) * 4 + k, t = f[a]; f[a] = f[b]; f[b] = t; } } else for (let y = 0; y < h; y++) u.subarray(y * w, (y + 1) * w).reverse(); }

function flatFrame(rgb, al, o, ox, oy, X0, Y0, cw, ch) {
  const { W, H, fw, fh } = P, out = Buffer.alloc(cw * ch * 4), cut = Math.max(0, o.shrink || 0) * .9, G = 1 + Math.max(0, -(o.shrink || 0)) * 2;
  for (let y = 0; y < ch; y++) { const fy = y + Y0 - oy; if (fy < 0 || fy >= fh) continue; const v = Math.max(0, Math.min(H - 1.001, (fy + .5) * H / fh - .5)), y0 = v | 0, ty = v - y0;
    for (let x = 0; x < cw; x++) { const fx = x + X0 - ox; if (fx < 0 || fx >= fw) continue; const u = Math.max(0, Math.min(W - 1.001, (fx + .5) * W / fw - .5)), x0 = u | 0, tx = u - x0, q = y0 * W + x0;
      let a = ((al[q] * (1 - tx) + al[q + 1] * tx) * (1 - ty) + (al[q + W] * (1 - tx) + al[q + W + 1] * tx) * ty) / 255; a = Math.min(1, Math.max(0, (a * G - cut) / (1 - cut))); if (a < .012) continue;
      const s = (fy * fw + fx) * 3, d = (y * cw + x) * 4; out[d] = rgb[s]; out[d + 1] = rgb[s + 1]; out[d + 2] = rgb[s + 2]; out[d + 3] = a * 255 + .5; } }
  return out;
}
// Smoother outlines: a flicker-free mask (middle value of three frames), rounded off, then made crisp again. 0 is off, 3 is most
let near3 = { at: -9, m: new Map() }; const alphaNear = (i, clean) => { if (near3.stamp !== P.stamp || near3.clean !== clean || near3.dir !== P.dir) near3 = { stamp: P.stamp, clean, dir: P.dir, m: new Map() }; let a = near3.m.get(i); if (!a) { a = readAlpha(i); if (clean) cleanSpecks(a, P.W, P.H); near3.m.set(i, a); if (near3.m.size > 4) near3.m.delete(near3.m.keys().next().value); } return a; };
function smoothMask(i, level, clean, p, tmp) {
  const { W, H } = P, N = W * H, a = alphaNear(i, clean), [s0, s1] = shotOf(i), b = i > s0 && P.done[i - 1] ? alphaNear(i - 1, clean) : a, c = i < s1 - 1 && P.done[i + 1] ? alphaNear(i + 1, clean) : a, k = H / 480, rs = [0, [1, 1], [2, 1, 1], [3, 2, 2]][level].map(r => Math.max(1, Math.round(r * k))), soft = P.kind === 'matte' && !P.flat;
  for (let q = 0; q < N; q++) { const x = a[q], y = b[q], z = c[q]; p[q] = (x > y ? (y > z ? y : x > z ? z : x) : (x > z ? x : y > z ? z : y)) / 255; }
  for (const r of soft ? rs.slice(0, 1) : rs) box(p, W, H, r, p, tmp); if (!soft) { const g = [0, 1.5, 1.9, 2.3][level]; for (let q = 0; q < N; q++) { const v = (p[q] - .5) * g + .5; p[q] = v < 0 ? 0 : v > 1 ? 1 : v; } } return p; }
let B = null;
function composeFrame(rgb, i, o, [ox, oy], X0, Y0, cw, ch) {
  const { W, H, fw, fh } = P, N = W * H, low = readRGB(i), al = readAlpha(i); if (o.clean) cleanSpecks(al, W, H);
  if (!B || B.N !== N) { B = { N, tmp: new F32(N) }; for (const k of ['p', 'g', 'gp', 'gg', 'a', 'b', 'mp', 'mg', 'wf', 'wb']) B[k] = new F32(N); for (const k of ['fr', 'fg', 'fb', 'br', 'bg', 'bb']) B[k] = new F32(N); }
  const sm = Math.min(3, o.smooth | 0); if (sm) { smoothMask(i, sm, o.clean, B.p, B.tmp); for (let k = 0; k < N; k++) al[k] = B.p[k] * 255 + .5; }
  if (P.flat) return flatFrame(rgb, al, o, ox, oy, X0, Y0, cw, ch);
  const { p, g, gp, gg, tmp } = B;
  for (let k = 0; k < N; k++) { const l = (low[k * 3] * .3 + low[k * 3 + 1] * .59 + low[k * 3 + 2] * .11) / 255, v = al[k] / 255; p[k] = v; g[k] = l; gp[k] = l * v; gg[k] = l * l; }
  // sharpen the edge to full size, guided by the picture itself
  const r = 2; box(p, W, H, r, B.mp, tmp); box(g, W, H, r, B.mg, tmp); box(gp, W, H, r, B.a, tmp); box(gg, W, H, r, B.b, tmp);
  for (let k = 0; k < N; k++) { const va = B.b[k] - B.mg[k] ** 2, co = B.a[k] - B.mg[k] * B.mp[k], A = co / (va + 4e-4); gp[k] = A; gg[k] = B.mp[k] - A * B.mg[k]; }
  box(gp, W, H, 1, B.a, tmp); box(gg, W, H, 1, B.b, tmp);
  // nearby pure-subject and pure-background colours, to remove the old background from soft edges
  const R = 7, cs = [['fr', 'br'], ['fg', 'bg'], ['fb', 'bb']];
  for (let k = 0; k < N; k++) { const v = p[k]; gp[k] = v > .9 ? v : v * v * .02; gg[k] = v < .1 ? 1 - v : (1 - v) ** 2 * .02; }
  box(gp, W, H, R, B.wf, tmp); box(gg, W, H, R, B.wb, tmp);
  const t2 = B.t2 && B.t2.length === N ? B.t2 : (B.t2 = new F32(N));
  cs.forEach(([f, b], c) => {
    for (let k = 0; k < N; k++) t2[k] = low[k * 3 + c] * gp[k]; box(t2, W, H, R, B[f], tmp);
    for (let k = 0; k < N; k++) t2[k] = low[k * 3 + c] * gg[k]; box(t2, W, H, R, B[b], tmp);
  });
  const out = Buffer.alloc(cw * ch * 4), sx = W / fw, sy = H / fh, lo = .06 + (o.shrink || 0) * .5, hi = .95 - (o.soften ? 0 : .05), grow = o.shrink < 0 ? -o.shrink : 0;
  const lean = [.45, .2, .1, .04][sm], hard = P.kind === 'track', L0 = Math.max(.02, lo + (hard ? [.22, .16, .14, .12][sm] : 0)), G = 1 + grow, HI = hard ? [.82, .86, .88, .9][sm] + Math.max(0, L0 - .5) : hi;
  for (let y = 0; y < ch; y++) {
    const fy = y + Y0 - oy; if (fy < 0 || fy >= fh) continue;
    const v = Math.max(0, Math.min(H - 1.001, (fy + .5) * sy - .5)), y0 = v | 0, ty = v - y0;
    for (let x = 0; x < cw; x++) {
      const fx = x + X0 - ox; if (fx < 0 || fx >= fw) continue;
      const u = Math.max(0, Math.min(W - 1.001, (fx + .5) * sx - .5)), x0 = u | 0, tx = u - x0, q = y0 * W + x0;
      const w0 = (1 - tx) * (1 - ty), w1 = tx * (1 - ty), w2 = (1 - tx) * ty, w3 = tx * ty, at = m => m[q] * w0 + m[q + 1] * w1 + m[q + W] * w2 + m[q + W + 1] * w3;
      const base = at(p); if (base < .004 && p[q] === 0 && p[q + 1] === 0 && p[q + W] === 0 && p[q + W + 1] === 0) continue;
      const s = (fy * fw + fx) * 3; let R0 = rgb[s], G0 = rgb[s + 1], B0 = rgb[s + 2], A = base;
      if (base < .995) {
        const l = (R0 * .3 + G0 * .59 + B0 * .11) / 255; A = at(B.a) * l + at(B.b); A = Math.max(base - lean, Math.min(base + lean, A));
      }
      A = (Math.min(1, A * G) - L0) / (HI - L0); if (A <= 0) continue; if (A > 1) A = 1;
      if (A < .99) {
        const wf = at(B.wf), wb = at(B.wb);
        if (wf > 1e-4) {
          const Fr = at(B.fr) / wf, Fg = at(B.fg) / wf, Fb = at(B.fb) / wf, has = wb > 1e-4, Br = has ? at(B.br) / wb : R0, Bg = has ? at(B.bg) / wb : G0, Bb = has ? at(B.bb) / wb : B0, K = Math.max(A, .35);
          R0 = Fr + (R0 - A * Fr - (1 - A) * Br) * K; G0 = Fg + (G0 - A * Fg - (1 - A) * Bg) * K; B0 = Fb + (B0 - A * Fb - (1 - A) * Bb) * K;
        }
      }
      const d = (y * cw + x) * 4; out[d] = Math.max(0, Math.min(255, R0)); out[d + 1] = Math.max(0, Math.min(255, G0)); out[d + 2] = Math.max(0, Math.min(255, B0)); out[d + 3] = A * 255 + .5;
    }
  }
  return out;
}

const cap = (px) => `scale='if(gt(iw,ih),min(${px},iw),-2)':'if(gt(iw,ih),-2,min(${px},ih))':flags=lanczos`;
async function encode(kind, dest, onp) {
  if (!stage) throw new Error('Make the cutout first.');
  const { cw, ch, fps, frames, count, pcm } = stage;
  const inp = ['-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${cw}x${ch}`, '-r', String(fps), '-i', 'pipe:0', ...(pcm ? ['-f', 's16le', '-ar', '48000', '-ac', '2', '-i', pcm] : [])];
  const how = {
    webm: ['-map', '0:v', ...(pcm ? ['-map', '1:a', '-c:a', 'libopus', '-b:a', '128k'] : ['-an']), '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '22', '-auto-alt-ref', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-threads', String(Math.min(16, os.cpus().length)), '-g', '60', dest],
    mov: ['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', '-an', dest],
    webp: ['-vf', `fps=${Math.min(25, fps)},${cap(640)}`, '-c:v', 'libwebp_anim', '-lossless', '0', '-q:v', '80', '-loop', '0', '-an', dest],
    gif: ['-filter_complex', `fps=${Math.min(25, fps)},${cap(480)},split[a][b];[a]palettegen=reserve_transparent=1:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:alpha_threshold=128`, '-loop', '0', '-an', dest],
    png: [path.join(dest, 'frame_%04d.png')],
  }[kind];
  if (kind === 'png') fs.mkdirSync(dest, { recursive: true });
  const e = ff([...inp, ...how], { input: true }); let k = 0;
  try { for await (const f of frames()) { await write(e.p.stdin, f); onp?.(++k, count); if (cancel) break; } } catch (x) { await e.done; throw x; }
  e.p.stdin.end(); await e.done;
}
// export something that is already in the library
async function program({ src, dest, look }) { // player + clip + a small label at the end = one file that runs by itself
  const tmp = path.join(cfg.temp, 'prog-' + Date.now() + '.webp');
  try {
    await ff(['-y', '-c:v', 'libvpx-vp9', '-i', src, '-vf', cap(Math.max(640, Math.min(1080, Math.round(look.big || 0)))), '-c:v', 'libwebp_anim', '-lossless', '0', '-q:v', '84', '-an', '-loop', '0', tmp]).done;
    let wav = Buffer.alloc(0); if (look.audio) { await ff(['-y', '-i', look.wav || src, '-vn', '-ac', '2', ...(look.wav ? ['-t', '600'] : []), '-ar', '44100', '-c:a', 'pcm_s16le', '-bitexact', '-map_metadata', '-1', '-f', 'wav', tmp + '.wav']).done; wav = fs.readFileSync(tmp + '.wav'); }
    const clip = fs.readFileSync(tmp), tail = Buffer.alloc(128); tail.write('CUTLOOSE', 0, 'latin1'); tail.writeBigUInt64LE(BigInt(clip.length), 8); tail.writeFloatLE(look.h, 16); tail.writeFloatLE(look.speed, 20); tail.writeFloatLE(look.opacity, 24); tail.writeUInt32LE(look.flip ? 1 : 0, 28); tail.writeBigUInt64LE(BigInt(wav.length), 112); tail.writeUInt32LE(look.sound ? (look.wav ? 3 : 1) : look.wav ? 2 : 0, 120); tail.writeUInt32LE({ front: 0, polite: 1, desk: 2 }[look.layer] || 0, 124);
    let nm = look.name; while (Buffer.byteLength(nm) > 78) nm = [...nm].slice(0, -1).join(''); tail.write(nm, 32, 'utf8');
    fs.writeFileSync(dest, Buffer.concat([fs.readFileSync(cfg.player), clip, wav, tail]));
  } finally { fs.rmSync(tmp, { force: true }); fs.rmSync(tmp + '.wav', { force: true }); }
}
async function recFinish({ src, dest, box }) { // cut the box out of the recording and make it a normal video with a proper length
  const e2 = v => Math.max(0, v).toFixed(5);
  await ff(['-y', '-fflags', '+genpts', '-i', src, '-vf', `crop=trunc(iw*${e2(box.w)}/2)*2:trunc(ih*${e2(box.h)}/2)*2:trunc(iw*${e2(box.x)}):trunc(ih*${e2(box.y)}),fps=30`, '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', '-b:v', '0', '-crf', '20', '-deadline', 'realtime', '-cpu-used', '7', '-row-mt', '1', '-threads', String(Math.min(16, os.cpus().length)), '-g', '60', ...(box.sound ? ['-c:a', 'libopus', '-b:a', '192k'] : ['-an']), dest]).done; return dest;
}
async function convert({ src, kind, dest, look, sound: snd, own }) {
  if (kind === 'exe') return program({ src, dest, look });
  if (own && ['webm', 'mov'].includes(kind)) { const t = path.join(cfg.temp, 'own-' + Date.now() + '.webm'); await ff(['-y', '-i', src, '-stream_loop', '-1', '-i', own, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'libopus', '-b:a', '160k', '-shortest', t]).done; try { return await convert({ src: t, kind, dest, look, sound: true }); } finally { fs.rmSync(t, { force: true }); } }
  const i = ['-y', '-c:v', 'libvpx-vp9', '-i', src];
  if (kind === 'webm') return snd ? fs.copyFileSync(src, dest) : ff(['-y', '-i', src, '-map', '0:v', '-c', 'copy', '-an', dest]).done;
  if (kind === 'png') { fs.mkdirSync(dest, { recursive: true }); return ff([...i, '-pix_fmt', 'rgba', path.join(dest, 'frame_%04d.png')]).done; }
  const fmt = { mov: ['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', ...(snd ? ['-c:a', 'pcm_s16le'] : ['-an']), dest], webp: ['-an', '-vf', `fps=25,${cap(640)}`, '-c:v', 'libwebp_anim', '-q:v', '80', '-loop', '0', dest], gif: ['-an', '-filter_complex', `fps=25,${cap(480)},split[a][b];[a]palettegen=reserve_transparent=1:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:alpha_threshold=128`, '-loop', '0', dest] }[kind];
  await ff([...i, ...fmt]).done;
}

// ---------- dressing up: find hands and heads, put things on them, make the clip again ----------
const GEAR = require('./ui/gear-art.js'), FIT = require('./ui/fit.js');
let D = null; const dressClose = () => { if (D) { try { fs.closeSync(D.fd); } catch {} fs.rmSync(D.dir, { recursive: true, force: true }); D = null; } };
async function dressOpen({ src, w, h, fps }) { // unpack the clip once, so every step after this is quick
  dressClose(); const dir = fs.mkdtempSync(path.join(cfg.temp, 'dress-')), f = path.join(dir, 'c.rgba');
  try { await ff(['-y', '-c:v', 'libvpx-vp9', '-i', src, '-map', '0:v', '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo', f]).done; } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  const n = Math.floor(fs.statSync(f).size / (w * h * 4)); if (!n) { fs.rmSync(dir, { recursive: true, force: true }); throw new Error('That cutout could not be read.'); } D = { dir, src, w, h, n, fps, fd: fs.openSync(f, 'r') }; return { n };
}
const dressFrame = i => { const b = Buffer.allocUnsafe(D.w * D.h * 4); fs.readSync(D.fd, b, 0, b.length, i * b.length); return b; };
async function dressScan() {
  const { w, h, n } = D, s = await cpuSession('pose'), N = 256, x = new F32(N * N * 3), pts = [], crown = [], boxes = []; let score = 0; const t0 = Date.now();
  for (let i = 0; i < n; i++) {
    const f = dressFrame(i); let x0 = w, x1 = -1, y0 = h, y1 = -1; for (let y = 0, p = 3; y < h; y++) for (let q = 0; q < w; q++, p += 4) if (f[p] > 100) { if (q < x0) x0 = q; if (q > x1) x1 = q; if (y < y0) y0 = y; if (y > y1) y1 = y; } if (x1 < x0) { x0 = y0 = 0; x1 = w - 1; y1 = h - 1; }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, z = Math.max(x1 - x0, y1 - y0, 8) * 1.25 / N, sub = Math.max(1, Math.min(6, Math.round(z * 1.4))); // several samples per point, so big clips are not read too coarsely
    for (let y = 0; y < N; y++) for (let q = 0; q < N; q++) { let r = 0, g = 0, b = 0; for (let j = 0; j < sub; j++) for (let k = 0; k < sub; k++) { const u = Math.round(cx + (q + (k + .5) / sub - N / 2) * z), v = Math.round(cy + (y + (j + .5) / sub - N / 2) * z); if (u < 0 || v < 0 || u >= w || v >= h) { r += 128; g += 128; b += 128; continue; } const p = (v * w + u) * 4, a = f[p + 3] / 255; r += f[p] * a + 128 * (1 - a); g += f[p + 1] * a + 128 * (1 - a); b += f[p + 2] * a + 128 * (1 - a); } const o = (y * N + q) * 3, m = 1 / (255 * sub * sub); x[o] = r * m; x[o + 1] = g * m; x[o + 2] = b * m; }
    const out = await s.run({ input_1: new ort.Tensor('float32', x, [1, N, N, 3]) }), k = out.Identity.data, sure = out.Identity_1.data[0], P = []; if (sure > .7) score++;
    for (let j = 0; j < 25; j++) P.push([Math.round(((k[j * 5] - N / 2) * z + cx) * 10) / 10, Math.round(((k[j * 5 + 1] - N / 2) * z + cy) * 10) / 10, sure > .25 ? Math.round(100 / (1 + Math.exp(-k[j * 5 + 3]))) / 100 : 0]);
    pts.push(P); boxes.push([x0, y0, x1, y1]); const e = [(P[2][0] + P[5][0]) / 2, (P[2][1] + P[5][1]) / 2], sh = [(P[11][0] + P[12][0]) / 2, (P[11][1] + P[12][1]) / 2], L = Math.hypot(e[0] - sh[0], e[1] - sh[1]) || 1, ux = (e[0] - sh[0]) / L, uy = (e[1] - sh[1]) / L; let c = 0, gap = 0, top = 0; for (; c < h; c++) { const u = Math.round(e[0] + ux * c), v = Math.round(e[1] + uy * c); if (u < 0 || v < 0 || u >= w || v >= h) break; if (f[(v * w + u) * 4 + 3] > 110) { top = c; gap = 0; } else if (++gap > 3) break; } crown.push(top);
    if (i % 3 === 0 || i === n - 1) send({ ev: 'dress', stage: 'scan', done: i + 1, total: n });
  }
  // a person has eyes above the shoulders above the hips, nearly all the time. A dog now and then fools the finder, but not for long
  const ok = pts.filter((p, i) => { const e = (p[2][1] + p[5][1]) / 2, s = (p[11][1] + p[12][1]) / 2, q = (p[23][1] + p[24][1]) / 2, H = boxes[i][3] - boxes[i][1]; return p[2][2] > .5 && s - e > H * .02 && q > e && Math.hypot(p[7][0] - p[8][0], p[7][1] - p[8][1]) < H * .6; }).length / n, found = score / n > .6 && ok > .6; log('dress scan', n, 'frames', Date.now() - t0, 'ms', 'score', (score / n).toFixed(2), 'shape', ok.toFixed(2));
  return { w, h, n, pts, crown, found };
}
function dressFollow({ frame, x, y, size }) { // follow whatever is at that spot through the whole clip, both ways
  const { w, h, n } = D, k = Math.min(1, 300 / h), W = Math.round(w * k), H = Math.round(h * k), r = Math.max(5, Math.min(13, Math.round((size || h * .12) * k * .45))), S = Math.max(8, Math.round(r * 1.5)), X = Array(n), Y = Array(n);
  const small = i => { const f = dressFrame(i), o = new F32(W * H * 4); for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) { const a0 = Math.floor(u / k), b0 = Math.floor(v / k), a1 = Math.min(w, Math.max(a0 + 1, Math.floor((u + 1) / k))), b1 = Math.min(h, Math.max(b0 + 1, Math.floor((v + 1) / k))); let R = 0, G = 0, B = 0, A = 0, c = 0; for (let b = b0; b < b1; b++) for (let a = a0; a < a1; a++) { const p = (b * w + a) * 4, t = f[p + 3] / 255; R += f[p] * t; G += f[p + 1] * t; B += f[p + 2] * t; A += t * 255; c++; } const q = (v * W + u) * 4; o[q] = R / c; o[q + 1] = G / c; o[q + 2] = B / c; o[q + 3] = A / c; } return o; };
  const cut = (im, cx, cy) => { const o = new F32((2 * r + 1) ** 2 * 4); let q = 0; for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) { const u = cx + i, v = cy + j, in_ = u >= 0 && v >= 0 && u < W && v < H, p = (v * W + u) * 4; for (let c = 0; c < 4; c++) o[q++] = in_ ? im[p + c] : 0; } return o; }, far = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; } return s; };
  const c0 = [Math.round(x * k), Math.round(y * k)], first = small(frame), T0 = cut(first, ...c0); { let on = 0; for (let i = 3; i < T0.length; i += 4) on += T0[i] > 60; if (on < T0.length / 4 * .12) throw new Error('There’s nothing there. Click right on the cutout.'); } X[frame] = x; Y[frame] = y;
  for (const dir of [1, -1]) { let [cx, cy] = c0, vx = 0, vy = 0, T1 = T0; for (let i = frame + dir; i >= 0 && i < n; i += dir) { const im = small(i); let best = 1e30, bx = cx, by = cy; for (let step = 2, R = S, ox = cx + vx, oy = cy + vy; step >= 1; step--) { const sx = Math.round(ox), sy = Math.round(oy); for (let v = sy - R; v <= sy + R; v += step) for (let u = sx - R; u <= sx + R; u += step) { if (u < 0 || v < 0 || u >= W || v >= H) continue; const p = cut(im, u, v), d = (far(p, T0) * .45 + far(p, T1) * .55) * (1 + .0004 * ((u - ox) ** 2 + (v - oy) ** 2)); if (d < best) { best = d; bx = u; by = v; } } ox = bx; oy = by; R = 2; } vx = (bx - cx) * .6; vy = (by - cy) * .6; cx = bx; cy = by; T1 = cut(im, cx, cy); X[i] = (cx + .0) / k; Y[i] = (cy + .0) / k; if (i % 4 === 0) send({ ev: 'dress', stage: 'follow', done: Math.abs(i - frame), total: n }); } }
  const ease = v => v.map((_, i) => { let s = 0, c = 0; for (let j = -2; j <= 2; j++) if (i + j >= 0 && i + j < n) { const g = [.4, .24, .06][Math.abs(j)]; s += v[i + j] * g; c += g; } return Math.round(s / c * 10) / 10; }); return { x: ease(X), y: ease(Y), u: size };
}
const dressThumb = (src, dest) => ff(['-y', '-c:v', 'libvpx-vp9', '-i', src, '-frames:v', '1', '-vf', "scale=-2:'min(ih,480)':flags=lanczos", '-pix_fmt', 'rgba', dest]).done;
const sprites = new Map(); async function sprite(k, skin) { // decoded once, with smaller copies for clean shrinking
  const key = k + (skin || ''); if (sprites.has(key)) return sprites.get(key); const G = skin ? { w: 240, h: 210, n: 'fist' } : GEAR[k], b = [], f = ff(['-f', 'webp_pipe', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], { input: true, onOut: d => b.push(d) }); f.p.stdin.end(fs.readFileSync(path.join(__dirname, 'ui', 'gear', k + '.webp'))); await f.done; const raw = Buffer.concat(b); if (raw.length !== G.w * G.h * 4) throw new Error('A picture is damaged: ' + G.n); if (skin) FIT.tone(raw, skin);
  let w = G.w, h = G.h, p = new F32(w * h * 4); for (let i = 0; i < raw.length; i += 4) { const a = raw[i + 3] / 255; p[i] = raw[i] * a; p[i + 1] = raw[i + 1] * a; p[i + 2] = raw[i + 2] * a; p[i + 3] = raw[i + 3]; } const L = [{ w, h, p, z: 1 }]; while (Math.min(w, h) > 12 && L.length < 6) { const s = L.at(-1), W = w + 1 >> 1, H = h + 1 >> 1, q = new F32(W * H * 4); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 4; c++) { let t = 0; for (const [a, b2] of [[0, 0], [1, 0], [0, 1], [1, 1]]) { const u = x * 2 + a, v = y * 2 + b2; if (u < w && v < h) t += s.p[(v * w + u) * 4 + c]; } q[(y * W + x) * 4 + c] = t / 4; } w = W; h = H; L.push({ w, h, p: q, z: s.z * 2 }); } sprites.set(key, L); return L;
}
function stamp(out, W, H, L, m, grips, face, fw, fh, ox, oy) { // lay one picture onto a premultiplied canvas through matrix m
  const det = m[0] * m[3] - m[1] * m[2]; if (Math.abs(det) < 1e-6) return; const k = Math.sqrt(Math.abs(det)); let lv = L[0]; for (const q of L) if (q.z * k <= .8) lv = q; const w0 = L[0].w, h0 = L[0].h, cs = [[0, 0], [w0, 0], [0, h0], [w0, h0]].map(([x, y]) => [m[0] * x + m[2] * y + m[4] + ox, m[1] * x + m[3] * y + m[5] + oy]), x0 = Math.max(0, Math.floor(Math.min(...cs.map(c => c[0]))) - 1), x1 = Math.min(W - 1, Math.ceil(Math.max(...cs.map(c => c[0]))) + 1), y0 = Math.max(0, Math.floor(Math.min(...cs.map(c => c[1]))) - 1), y1 = Math.min(H - 1, Math.ceil(Math.max(...cs.map(c => c[1]))) + 1), { w, h, p, z } = lv, ia = m[3] / det, ib = -m[1] / det, ic = -m[2] / det, id = m[0] / det;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const X = x + .5 - ox - m[4], Y = y + .5 - oy - m[5], u = (ia * X + ic * Y) / z - .5, v = (ib * X + id * Y) / z - .5; if (u < -1 || v < -1 || u > w || v > h) continue; const a = Math.floor(u), b = Math.floor(v), fx = u - a, fy = v - b; let r = 0, g = 0, l = 0, A = 0; for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) { const q = a + i, t = b + j; if (q < 0 || t < 0 || q >= w || t >= h) continue; const e = (i ? fx : 1 - fx) * (j ? fy : 1 - fy), s = (t * w + q) * 4; r += p[s] * e; g += p[s + 1] * e; l += p[s + 2] * e; A += p[s + 3] * e; } if (A < .5) continue;
    if (grips) { const d = Math.hypot(x + .5 - ox - grips[0], y + .5 - oy - grips[1]) / grips[2]; if (d < 1) { const t = Math.min(1, (1 - d) * 3.5), fxx = x - ox, fyy = y - oy, al = fxx >= 0 && fyy >= 0 && fxx < fw && fyy < fh ? face[(fyy * fw + fxx) * 4 + 3] / 255 : 0, keep = 1 - t * al; r *= keep; g *= keep; l *= keep; A *= keep; } } // the fingers close around the handle
    const o = (y * W + x) * 4, n = 1 - A / 255; out[o] = r + out[o] * n; out[o + 1] = g + out[o + 1] * n; out[o + 2] = l + out[o + 2] * n; out[o + 3] = A + out[o + 3] * n; }
}
async function dressBake({ items, pose, follow, dest, thumb }) {
  const { w, h, n, fps } = D, R = FIT.rig(pose, follow || {}), L = FIT.order(items || [], GEAR).map(it => ({ it, G: GEAR[it.k], T: FIT.lay(R, it, GEAR) })).filter(q => q.T); for (const q of L) { q.S = await sprite(q.it.k); q.F = FIT.fist(q.it, q.G, q.T); if (q.F) { if (!/^#[0-9a-f]{6}$/i.test(q.F.skin)) q.F.skin = FIT.SKINS[1][0]; q.F.S = await sprite(q.F.pic, q.F.skin); } } let x0 = 0, y0 = 0, x1 = w, y1 = h;
  for (const { G, T } of L.flatMap(q => q.F ? [q, { G: q.F, T: q.F }] : [q])) for (const m of T.m) for (const [x, y] of [[0, 0], [G.w, 0], [0, G.h], [G.w, G.h]]) { const X = m[0] * x + m[2] * y + m[4], Y = m[1] * x + m[3] * y + m[5]; x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y); }
  const ox = Math.min(w, Math.ceil(-x0)), oy = Math.min(h, Math.ceil(-y0)); let W = Math.min(ox + 2 * w, Math.ceil(x1) + ox), H = Math.min(oy + 2 * h, Math.ceil(y1) + oy); W += W % 2; H += H % 2;
  const e = ff(['-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(fps), '-i', 'pipe:0', '-i', D.src, '-map', '0:v', '-map', '1:a?', '-c:a', 'copy', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '20', '-auto-alt-ref', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-threads', String(Math.min(16, os.cpus().length)), '-g', '60', dest], { input: true });
  try { for (let i = 0; i < n; i++) { const f = dressFrame(i), c = new F32(W * H * 4); for (const { it, T, S, G, F } of L) if (FIT.behind(it, G)) { stamp(c, W, H, S, T.m[i], null, f, w, h, ox, oy); if (F) stamp(c, W, H, F.S, F.m[i], null, f, w, h, ox, oy); }
    for (let y = 0; y < h; y++) for (let x = 0, p = y * w * 4, o = ((y + oy) * W + ox) * 4; x < w; x++, p += 4, o += 4) { const A = f[p + 3]; if (!A) continue; const a = A / 255, k = 1 - a; c[o] = f[p] * a + c[o] * k; c[o + 1] = f[p + 1] * a + c[o + 1] * k; c[o + 2] = f[p + 2] * a + c[o + 2] * k; c[o + 3] = A + c[o + 3] * k; }
    for (const { it, T, S, G, F } of L) if (!FIT.behind(it, G)) { stamp(c, W, H, S, T.m[i], T.grip[i], f, w, h, ox, oy); if (F) stamp(c, W, H, F.S, F.m[i], null, f, w, h, ox, oy); }
    const b = Buffer.alloc(W * H * 4); for (let p = 0; p < b.length; p += 4) { const A = c[p + 3]; if (A < .5) continue; const k = 255 / A; b[p] = Math.min(255, c[p] * k + .5); b[p + 1] = Math.min(255, c[p + 1] * k + .5); b[p + 2] = Math.min(255, c[p + 2] * k + .5); b[p + 3] = Math.min(255, A + .5); } await write(e.p.stdin, b); if (i % 3 === 0 || i === n - 1) send({ ev: 'dress', stage: 'bake', done: i + 1, total: n }); } } catch (x) { e.p.kill(); await e.done.catch(() => {}); throw x; }
  e.p.stdin.end(); await e.done; if (thumb) await dressThumb(dest, thumb);
  const arm = L.filter(q => q.G.at === 'hand').at(-1); return { w: W, h: H, n, ox, oy, armed: arm ? { k: arm.it.k, type: arm.G.type, n, mz: arm.T.mz.map(([x, y]) => [Math.round((x + ox) / W * 1000) / 1000, Math.round((y + oy) / H * 1000) / 1000]) } : null };
}

const api = {
  settings: s => { Object.assign(settings, s); }, probe: a => probe(a.file), heic, preparePhoto, grab: a => grab(a.file, a.t, a.width || 960),
  prepare, pick, warm: async () => { await cpuSession('pick_enc'); await cpuSession('pick_dec'); },
  embed: a => embed(a.frame), track: async a => { P.stamp = (P.stamp || 0) + 1; const r = await track(a); P.stamp++; return r; },
  alpha: a => P && P.done[a.frame] ? new Uint8Array(readAlpha(a.frame)) : null,
  render, saveProject, loadProject, fromClip, saveFile, openFile, still, setAlpha, brush, deletePiece, tidy, undoEdit, problems, scan, issueMask, fixIssues, outFrame, testCard, clearShot, startOver, recFinish, convert, dressOpen, dressScan, dressFollow, dressBake, dressClose, dressThumb: ({ src, dest }) => dressThumb(src, dest), cancel: () => { cancel = true; }, close: closeProject,
};
// "cancel" skips the queue; everything else runs one at a time
let q = Promise.resolve();
port.on('message', ({ data: m }) => {
  if (m.op === 'cancel') { cancel = true; return send({ id: m.id, ok: true }); }
  if (['alpha', 'setAlpha', 'brush', 'deletePiece', 'undoEdit', 'outFrame', 'issueMask'].includes(m.op)) { try { return send({ id: m.id, ok: true, data: api[m.op](m.args) }); } catch (e) { return send({ id: m.id, ok: false, error: String(e.message) }); } }
  q = q.then(async () => { try { send({ id: m.id, ok: true, data: await api[m.op](m.args || {}) }); } catch (e) { console.error(e); send({ id: m.id, ok: false, error: String(e.message || e) }); } });
});
process.on('exit', () => { for (const p of live) p.kill(); closeProject(); });
send({ ev: 'ready' });
