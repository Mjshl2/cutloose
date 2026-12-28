// Looks for a newer Cutloose on GitHub and fetches only the files that changed. swap.js puts them in at the next start
const { app, net } = require('electron'), fs = require('fs'), path = require('path'), { place, sha, newer, read, wipe } = require('./swap.js');
const HOME = process.env.CUTLOOSE_UPDATES || 'https://raw.githubusercontent.com/Mjshl2/cutloose/', VERSION = require('./package.json').version, PAGE = 'https://github.com/Mjshl2/cutloose/releases';
module.exports = function updater({ auto, tell }) {
  const dir = path.join(app.getPath('userData'), 'update'), RES = process.resourcesPath, BASE = require('./package.json').base, S = { st: 'idle', version: '', note: '', pct: 0 }; let busy = null, last = 0;
  const set = o => { Object.assign(S, o); tell(S); }, F = f => path.join(dir, f);
  const get = async u => { const c = new AbortController(); let t; const alive = () => { clearTimeout(t); t = setTimeout(() => c.abort(), 30000); }; alive(); try { const r = await net.fetch(u, { cache: 'no-store', signal: c.signal }); if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status }); const L = []; for await (const b of r.body) { alive(); L.push(Buffer.from(b)); } return Buffer.concat(L); } finally { clearTimeout(t); } };
  async function look(asked) {
    const r0 = read(F('ready.json')), here = VERSION; if (asked) set({ st: 'looking', note: '' });
    let m; try { m = JSON.parse(await get(HOME + 'main/update.json')); } catch (e) { return set(r0 ? { st: 'ready', version: r0.version } : { st: 'idle', note: asked ? e.status === 404 ? 'No updates have been published yet.' : 'Couldn’t reach the update page. Check your internet connection.' : '' }); }
    if (!/^\d+\.\d+\.\d+$/.test(m.version) || !newer(m.version, here)) return set({ st: 'idle', note: 'You have the newest version.' });
    if (r0?.version === m.version) return set({ st: 'ready', version: m.version });
    if (!asked && read(F('bad.json'))?.version === m.version) return set({ st: 'idle', note: `Version ${m.version} wouldn’t start here, so the previous one was put back.` });
    if (m.base !== BASE) return set({ st: 'installer', version: m.version });
    if (!/^[0-9a-f]{40}$/.test(m.ref)) throw new Error('bad ref'); fs.mkdirSync(dir, { recursive: true });
    try { const f = path.join(RES, 'app', '.w'); fs.writeFileSync(f, ''); fs.rmSync(f); } catch { return set({ st: 'idle', note: 'Cutloose can’t change its own folder. Install the new version by hand.' }); }
    const L = Object.entries(m.files).filter(([p, [h]]) => { const to = place(RES, p); if (!to) throw new Error('unexpected file ' + p); return sha(to) !== h; }), all = L.reduce((n, [, [, s]]) => n + s, 0) || 1; let got = 0;
    fs.rmSync(F('ready.json'), { force: true }); set({ st: 'loading', version: m.version, pct: 0, note: '' }); const todo = [...L];
    const one = async () => { for (let q; (q = todo.shift());) { const [p, [h, s]] = q, to = path.join(dir, 'files', p); if (sha(to) !== h) { let b, e1; for (let i = 0; i < 3 && !b; i++) try { b = await get(HOME + m.ref + '/' + p.split('/').map(encodeURIComponent).join('/')); } catch (e) { e1 = e; await new Promise(r => setTimeout(r, 1500 * (i + 1))); } if (!b) throw e1; fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, b); if (sha(to) !== h) { fs.rmSync(to); throw new Error('damaged ' + p); } } got += s; const pct = Math.floor(100 * got / all); if (pct > S.pct) set({ pct }); } };
    await Promise.all([1, 2, 3, 4, 5].map(one));
    fs.writeFileSync(F('ready.tmp'), JSON.stringify({ version: m.version, notes: m.notes || [], files: Object.fromEntries(L.map(([p, [h]]) => [p, h])) })); fs.renameSync(F('ready.tmp'), F('ready.json')); set({ st: 'ready', version: m.version });
  }
  const check = asked => busy ||= (last = Date.now(), look(asked).catch(() => set({ st: 'idle', note: 'The update didn’t download completely. It carries on next time.' })).finally(() => busy = null));
  const good = () => { if (fs.existsSync(F('trying.json'))) { fs.rmSync(F('trying.json'), { force: true }); wipe(F('before')); fs.rmSync(F('bad.json'), { force: true }); } }; // it started fine, so the old files can go
  const news = () => { const n = read(F('news.json')); fs.rmSync(F('news.json'), { force: true }); return n; };
  if (app.isPackaged) { setTimeout(good, 12000); setTimeout(() => auto() && check(), +process.env.CUTLOOSE_SOON || 15000); setInterval(() => auto() && Date.now() - last > 6 * 36e5 && check(), 10 * 6e4); }
  const r = read(F('ready.json')); if (r && newer(r.version, VERSION)) Object.assign(S, { st: 'ready', version: r.version });
  return { S, check, good, news, page: PAGE };
};
