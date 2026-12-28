// Puts downloaded files in place, and takes them out again if the new version won't start
const fs = require('fs'), path = require('path'), { createHash } = require('crypto');
const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }, sha = f => { try { return createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return ''; } };
const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
// where a file of the repo lives on this PC. Anything else is refused
const CODE = /^(main|boot|swap|update|engine|walk|winlist|preload)\.js$|^package\.json$|^(ui|heic)\//, BESIDE = /^examples\/|^NOTICES\.txt$/;
function place(res, p) { if (typeof p !== 'string' || !/^[\w. ()/-]+$/.test(p) || p.split('/').some(s => !s || /^\.+$/.test(s))) return null; return CODE.test(p) ? path.join(res, 'app', p) : BESIDE.test(p) ? path.join(res, p) : null; }
const put = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); };
const wipe = d => fs.rmSync(d, { recursive: true, force: true });
function back(dir, res) { // the files that were there before
  const t = read(path.join(dir, 'trying.json')); if (!t) return;
  for (const p of t.had) put(path.join(dir, 'before', p), place(res, p)); for (const p of t.added) fs.rmSync(place(res, p), { force: true });
}
function undo(data, res) {
  const dir = path.join(data, 'update'), t = read(path.join(dir, 'trying.json')); if (!t) return false; back(dir, res);
  if (t.done) fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ version: t.version })); // cut off halfway by a power cut is not the new version's fault
  for (const f of ['trying.json', 'ready.json', 'news.json']) fs.rmSync(path.join(dir, f), { force: true }); wipe(path.join(dir, 'before')); wipe(path.join(dir, 'files')); return true;
}
function start(data, res) {
  const dir = path.join(data, 'update'), tryF = path.join(dir, 'trying.json'), readyF = path.join(dir, 'ready.json'), now = read(path.join(res, 'app', 'package.json')).version;
  const t = read(tryF);
  if (t) {
    if (t.done && t.version !== now) { fs.rmSync(tryF, { force: true }); wipe(path.join(dir, 'before')); } // another version was installed by hand since
    else if (!t.done || t.starts >= 2) { undo(data, res); return 'back'; }
    else { t.starts++; fs.writeFileSync(tryF, JSON.stringify(t)); return 'trying'; }
  }
  const r = read(readyF); if (!r) return; const here = read(path.join(res, 'app', 'package.json')).version;
  const from = p => path.join(dir, 'files', p), L = Object.entries(r.files || {});
  if (!newer(r.version, here) || !L.length || L.some(([p, h]) => !place(res, p) || sha(from(p)) !== h)) { wipe(path.join(dir, 'files')); fs.rmSync(readyF, { force: true }); return 'stale'; }
  const had = L.map(l => l[0]).filter(p => fs.existsSync(place(res, p))), T = { version: r.version, was: here, notes: r.notes, had, added: L.map(l => l[0]).filter(p => !had.includes(p)), starts: 0, done: false };
  wipe(path.join(dir, 'before')); for (const p of had) put(place(res, p), path.join(dir, 'before', p)); fs.writeFileSync(tryF, JSON.stringify(T));
  try { for (const [p, h] of L.sort((a, b) => (a[0] === 'package.json') - (b[0] === 'package.json'))) { put(from(p), place(res, p)); if (sha(place(res, p)) !== h) throw new Error(p); } }
  catch { back(dir, res); fs.rmSync(tryF, { force: true }); return 'failed'; } // a file was busy or the folder is read-only: the old version runs, and it is tried again next time
  T.done = true; T.starts = 1; fs.writeFileSync(tryF, JSON.stringify(T)); fs.writeFileSync(path.join(dir, 'news.json'), JSON.stringify({ version: T.version, notes: T.notes })); wipe(path.join(dir, 'files')); fs.rmSync(readyF, { force: true }); return 'updated';
}
module.exports = { start, undo, place, sha, newer, read, wipe };
