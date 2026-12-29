const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, screen, protocol, session, desktopCapturer, nativeImage, utilityProcess, shell, Notification, globalShortcut, net } = require('electron');
app.commandLine.appendSwitch('ignore-gpu-blocklist'); app.commandLine.appendSwitch('enable-unsafe-swiftshader'); // the 3D places still open on a PC without a usable graphics driver
const path = require('path'), fs = require('fs'), os = require('os'), { pathToFileURL } = require('url');
const TEST = process.env.CUTLOOSE_TEST, VERSION = require('./package.json').version; // not app.getVersion(): that is read before an update goes in
app.setAppUserModelId('app.cutloose.desktop');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,WebRtcHideLocalIpsWithMdns'); // keep dancers moving behind other windows
protocol.registerSchemesAsPrivileged([{ scheme: 'cl', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

const DATA = app.getPath('userData'), LIB = path.join(DATA, 'library'), TEMP = path.join(os.tmpdir(), 'cutloose'), STATE = path.join(DATA, 'state.json');
const { platforms, Walker } = require('./walk.js'), { BAR, CELL, barButton } = require('./ui/frame.js');
const RES = app.isPackaged ? process.resourcesPath : __dirname, ICON = path.join(__dirname, 'ui', 'icon.png');
fs.mkdirSync(LIB, { recursive: true }); fs.rmSync(TEMP, { recursive: true, force: true }); fs.mkdirSync(TEMP, { recursive: true });
let state = { device: 'gpu0', hidden: false, dancers: [], music: false, walk: false, layer: 'front', recent: [] };
try { Object.assign(state, JSON.parse(fs.readFileSync(STATE, 'utf8'))); } catch {}
for (const d of state.dancers) d.layer ??= d.top === false ? 'polite' : 'front';
// a slip somewhere must never freeze the desktop with an error box: note it and carry on
process.on('uncaughtException', e => { try { fs.appendFileSync(path.join(DATA, 'engine.log'), new Date().toISOString() + ' app error ' + (e.stack || e) + '\n'); } catch {} if (TEST) console.log('APPERR', e.stack || e); });
process.on('unhandledRejection', e => { try { fs.appendFileSync(path.join(DATA, 'engine.log'), new Date().toISOString() + ' app rejection ' + (e?.stack || e) + '\n'); } catch {} if (TEST) console.log('APPREJ', e?.stack || e); });
let saveT; const save = () => { clearTimeout(saveT); saveT = setTimeout(saveNow, 300); };
const saveNow = () => { clearTimeout(saveT); try { fs.writeFileSync(STATE + '.tmp', JSON.stringify(state)); fs.renameSync(STATE + '.tmp', STATE); } catch {} };

// ---------- engine ----------
let engine, seq = 0, waiting = new Map(), quitting = false;
function startEngine() {
  const ffmpeg = process.platform === 'win32' ? path.join(RES, 'bin', 'ffmpeg.exe') : 'ffmpeg';
  engine = utilityProcess.fork(path.join(__dirname, 'engine.js'), [JSON.stringify({ ffmpeg, models: path.join(RES, 'models'), player: path.join(RES, 'bin', 'player.exe'), temp: TEMP, log: path.join(DATA, 'engine.log'), version: VERSION })], { serviceName: 'Cutloose engine', stdio: TEST ? 'inherit' : 'ignore' });
  engine.on('message', m => {
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); w && (m.ok ? w[0](m.data) : w[1](new Error(m.error))); }
    else if (m.ev === 'dress') { dressWin?.webContents.send('engine', m); if (arming) studio?.webContents.send('engine', { ...m, ...arming }); } else studio?.webContents.send('engine', m);
  });
  engine.on('exit', () => {
    for (const w of waiting.values()) w[1](new Error('The cutout engine stopped, probably because it ran out of memory. Try a lower detail setting.')); waiting.clear();
    if (!quitting) { studio?.webContents.send('engine', { ev: 'restarted' }); startEngine(); }
  });
  call('settings', { device: state.device }).catch(() => {});
}
let dressWin = null, arming = null;
const call = (op, args) => new Promise((r, j) => { const id = ++seq; waiting.set(id, [r, j]); engine.postMessage({ id, op, args }); });

// ---------- library ----------
const EXDIR = path.join(RES, 'examples'), isEx = id => String(id).startsWith('ex-'); // examples come with the program and are never changed
const itemDir = id => path.join(isEx(id) ? EXDIR : LIB, path.basename(String(id)));
const examples = () => { try { return fs.readdirSync(EXDIR).filter(isEx).map(id => ({ id, ...JSON.parse(fs.readFileSync(path.join(EXDIR, id, 'meta.json'), 'utf8')), ...(state.names?.[id] ? { name: state.names[id] } : {}), ready: true, project: false, ex: true })); } catch { return []; } };
const shown = () => [...library(), ...(state.examples ? examples() : [])]; // what the main window lists
function library() {
  return fs.readdirSync(LIB).map(id => { try { return { id, ...JSON.parse(fs.readFileSync(path.join(LIB, id, 'meta.json'), 'utf8')), ready: fs.existsSync(path.join(LIB, id, 'clip.webm')), project: fs.existsSync(path.join(LIB, id, 'project', 'project.json')) }; } catch { return null; } }).filter(Boolean).sort((a, b) => b.made - a.made);
}
const item = id => (isEx(id) ? examples() : library()).find(i => i.id === id);

// ---------- dancers ----------
const wins = new Map(); // dancer id -> window
const PAD = 0;
function sizeOf(d, it) { const h = Math.max(60, Math.round(d.h)); return [Math.max(30, Math.round(h * it.w / it.h)), h]; }
function spawnDancer(d) {
  const it = item(d.item); if (!it?.ready) return false;
  const [w, h] = sizeOf(d, it); keepOnScreen(d, w, h);
  const win = new BrowserWindow({
    x: d.x, y: d.y, width: w, height: h, transparent: true, frame: false, resizable: false, hasShadow: false, skipTaskbar: true, alwaysOnTop: d.layer === 'front', focusable: false, show: false,
    minimizable: false, maximizable: false, fullscreenable: false, title: it.name, backgroundColor: '#00000000', icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  if (d.layer === 'front') win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true);
  win.loadURL(`cl://ui/dancer.html?id=${d.id}`);
  win.once('ready-to-show', () => { if (!state.hidden) win.showInactive(); layerSoon(); });
  win.on('closed', () => { wins.delete(d.id); if (bar?.id === d.id) hideBar(); if (!wins.size && bar) { const w = bar.win; bar = null; if (!w.isDestroyed()) w.destroy(); } });
  wins.set(d.id, win); own.add(handle(win)); if (d.walk) startWalk(d); hear(); return true;
}
function keepOnScreen(d, w, h) { // a monitor may have been unplugged since last time
  const a = screen.getDisplayMatching({ x: d.x, y: d.y, width: w, height: h }).workArea;
  const seen = Math.min(d.x + w, a.x + a.width) - Math.max(d.x, a.x) > 30 && Math.min(d.y + h, a.y + a.height) - Math.max(d.y, a.y) > 30;
  if (!seen) { d.x = a.x + a.width - w - 60; d.y = a.y + a.height - h; }
  if (d.sit) d.y = floorOf(d, w, h) - h;
}
const floorOf = (d, w, h) => { const a = screen.getDisplayMatching({ x: d.x, y: d.y, width: w, height: h }).workArea; return a.y + a.height; };
function addDancer(id, from) {
  const it = item(id); if (!it?.ready) return;
  const a = screen.getPrimaryDisplay().workArea, h = Math.min(it.h, Math.round(a.height * .42)), w = Math.round(h * it.w / it.h), k = state.dancers.length;
  const d = { h, x: Math.max(a.x, a.x + a.width - w - 60 - (k * 190) % Math.max(200, a.width - w - 100)), y: a.y + a.height - h, flip: false, speed: 1, opacity: 1, layer: state.layer, paused: false, ghost: false, sit: true, music: state.music, walk: state.walk, ...(!from && !state.dancers.some(q => q.item === id) && state.homes?.[id] ? { ...state.homes[id], home: state.homes[id] } : {}), ...from, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), item: id };
  if (from) d.x += 80;
  state.dancers.push(d); if (state.hidden) showAll(true); spawnDancer(d); tellAll(); changed();
}
const dancer = id => state.dancers.find(d => d.id === id);
function place(d, keepFeet = true) {
  const win = wins.get(d.id), it = item(d.item); if (!win || !it) return;
  const b = win.getBounds(), [w, h] = sizeOf(d, it);
  if (keepFeet) { d.x = Math.round(b.x + b.width / 2 - w / 2); d.y = b.y + b.height - h; }
  if (d.sit) d.y = floorOf(d, w, h) - h;
  win.setResizable(true); win.setBounds({ x: Math.round(d.x), y: Math.round(d.y), width: w, height: h }); win.setResizable(false);
}
function update(id, patch) {
  const d = dancer(id); if (!d) return; Object.assign(d, patch); const win = wins.get(id);
  if (win) {
    if ('layer' in patch) { win.setAlwaysOnTop(d.layer === 'front', d.layer === 'front' ? 'screen-saver' : 'normal'); layerSoon(); }
    if ('ghost' in patch) { if (hot === id) hot = null; win.setIgnoreMouseEvents(true); }
    if ('h' in patch || 'sit' in patch) place(d);
    if ('walk' in patch) d.walk ? startWalk(d) : stopWalk(d);
    if ('h' in patch && walkers.has(id)) { const k = walkers.get(id), b = win.getBounds(); k.w = b.width; k.h = b.height; }
    tellAll();
  }
  hear(); changed();
}
function removeDancer(id) { walkers.delete(id); state.dancers = state.dancers.filter(d => d.id !== id); wins.get(id)?.destroy(); hear(); tellAll(); changed(); }
function showAll(v) { state.hidden = !v; for (const w of wins.values()) v ? w.showInactive() : w.hide(); hear(); tellAll(); layerSoon(); changed(); }
let menuT; function changed() { save(); clearTimeout(menuT); menuT = setTimeout(() => { trayMenu(); studio?.webContents.send('desk', deskInfo()); }, 60); }
const up = require('./update.js')({ auto: () => state.autoUpdate !== false, tell: s => { const k = s.st + s.version; if (k !== upK) { upK = k; trayMenu(); } studio?.webContents.send('desk', deskInfo()); } }); let upK = '';
async function restart() { if (studio && !await askLeave()) return; unsaved = false; app.relaunch({ args: process.argv.slice(1).filter(a => a !== '--hidden' && !isProj(a)).concat(studio ? [] : ['--hidden']) }); app.quit(); }
const deskInfo = () => ({ up: { ...up.S, auto: state.autoUpdate !== false }, examples: !!state.examples, dancers: state.dancers, hidden: state.hidden, music: state.music, walk: state.walk, layer: state.layer, version: VERSION, recent: (state.recent || []).map(f => ({ file: f, name: path.basename(f, path.extname(f)) })), device: state.device, login: loginOn() });

const SIZES = [['Tiny', .15], ['Small', .28], ['Medium', .42], ['Large', .65], ['Full height', 1]], SPEEDS = [['Slow motion', .5], ['Relaxed', .75], ['Normal', 1], ['Quick', 1.25], ['Hyper', 1.75]], LAYERS = [['In front of everything', 'front'], ['Behind the app I’m using', 'polite'], ['On the desktop only, behind all apps', 'desk']];
const screenH = d => (wins.get(d.id) ? screen.getDisplayMatching(wins.get(d.id).getBounds()) : screen.getPrimaryDisplay()).workArea.height;
function savePlaces(list) { for (const d of list) { d.home = { x: d.x, y: d.y, h: d.h, sit: d.sit }; (state.homes ||= {})[d.item] = d.home; } saveNow(); tell(list.length === 1 ? `${item(list[0].item)?.name || 'It'} will come back to this spot` : 'Everyone will come back to these spots'); changed(); }
function goHome(list) { for (const d of list) if (d.home) { Object.assign(d, d.home); if (d.walk) update(d.id, { walk: false }); Object.assign(d, d.home); const it = item(d.item); keepOnScreen(d, ...sizeOf(d, it)); place(d, false); } changed(); }
const tell = body => { try { if (Notification.isSupported()) new Notification({ title: 'Position saved', body, icon: ICON, silent: true }).show(); } catch {} };
function openEdit(it) { openStudio(); const go = () => studio?.webContents.send('engine', { ev: 'edit', id: it }); studio.webContents.isLoading() ? studio.webContents.once('did-finish-load', () => setTimeout(go, 400)) : go(); }
function dancerItems(id) {
  const d = dancer(id); if (!d) return []; const it = item(d.item) || {}, H = screenH(d);
  const radio = (label, on, patch) => ({ label, type: 'radio', checked: on, click: () => update(id, patch) }), near = (a, b) => Math.abs(a - b) < H * .04;
  return [
    { label: d.paused ? 'Play' : 'Pause', click: () => update(id, { paused: !d.paused }) },
    { label: 'Speed', submenu: SPEEDS.map(([l, k]) => radio(l, d.speed === k, { speed: k })) },
    { label: 'Size', submenu: SIZES.map(([l, k]) => radio(l, near(d.h, H * k), { h: Math.round(H * k) })) },
    { label: 'My own sound…', click: () => { openStudio(); soundPick({ id: d.item, which: 'desk' }); } }, { label: 'Dress up…', click: () => openDress({ id: d.item }) },
    { label: 'Sound', visible: !mine(d.item)?.on, enabled: !!it.audio && !d.music, submenu: [['Off', 0], ['Quiet', .3], ['Medium', .6], ['Full', 1]].map(([l, k]) => ({ label: l, type: 'radio', checked: (it.sound || 0) === k, click: () => ops.setSound({ id: it.id, sound: k }) })) },
    { label: 'See-through', submenu: [['Solid', 1], ['75%', .75], ['50%', .5], ['25%', .25]].map(([l, k]) => radio(l, d.opacity === k, { opacity: k })) },
    { label: 'Face the other way', type: 'checkbox', checked: d.flip, click: () => update(id, { flip: !d.flip }) },
    { type: 'separator' },
    { label: 'Save position on the desktop', click: () => savePlaces([d]) },
    { label: 'Go back to saved position', enabled: !!d.home, click: () => goHome([d]) },
    { label: 'Stand on the taskbar', type: 'checkbox', enabled: !d.walk, checked: d.sit, click: () => update(id, { sit: !d.sit }) },
    { label: 'Where it shows', submenu: LAYERS.map(([l, k]) => radio(l, d.layer === k, { layer: k })) },
    { label: 'Click straight through (undo from the tray icon)', type: 'checkbox', checked: d.ghost, click: () => update(id, { ghost: !d.ghost }) },
    { type: 'separator' },
    { label: 'Dance to the music', type: 'checkbox', checked: !!d.music, click: () => update(id, { music: !d.music }) },
    { label: 'Walk around on my windows', type: 'checkbox', checked: !!d.walk, click: () => update(id, { walk: !d.walk }) },
    { type: 'separator' },
    { label: 'Edit this cutout', click: () => openEdit(d.item) },
    { label: 'Save as its own program…', click: () => ops.export({ id: d.item, kind: 'exe', look: d }).catch(e => dialog.showErrorBox('It could not be saved', String(e.message || e))) },
    { label: 'Duplicate', click: () => { const { id: _, item: i, home, ...r } = d; addDancer(i, r); } },
    { label: 'Delete from the desktop', click: () => toBin(id) },
  ];
}
function dancerMenu(id) { if (!wins.has(id)) return; Menu.buildFromTemplate([...dancerItems(id), { type: 'separator' }, { label: 'Open Cutloose', click: openStudio }]).popup({ window: wins.get(id) }); }

// ---------- walking on windows ----------
const own = new Set(), walkers = new Map(), handle = w => { try { return String(w.getNativeWindowHandle().readBigUInt64LE()); } catch { return ''; } };
let native = null, layerT = null, list = null, ground = [], walkT = null, lastWin = 0, lastTick = 0;
const FAKE = !app.isPackaged && process.env.CUTLOOSE_NATIVE;
if (process.platform === 'win32' || FAKE) try { native = require(FAKE || './winlist.js'); list = native.list; } catch (e) { console.error('window list', e); }
// ---------- a sound of the person's own for any cutout: one for the desktop, one for being hit in the games ----------
const SNDDIR = path.join(DATA, 'sounds'), mine = id => { const m = state.mySnd?.[id]; return m && fs.existsSync(path.join(SNDDIR, m.file)) ? m : null; };
const SOUNDS = [{ name: 'Sounds', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus', 'webm', 'mp4', 'mov', 'mkv'] }];
const isFig = id => /^fig:[a-z]{2,20}$/.test(id), hits = id => [].concat(state.gameSnd?.[id] || []).filter(f => fs.existsSync(f)), hitNames = id => state.hitN?.[id] || hits(id).map(f => path.basename(f)), snds = () => Object.fromEntries(Object.keys(state.gameSnd || {}).map(k => [k, hits(k).length]).filter(q => q[1]));
const soundInfo = id => { const it = item(id), m = mine(id), h = hits(id).length; return { name: it?.name, clip: !!it?.audio, clipOn: !!it?.sound, own: m && { name: m.name, on: !!m.on, vol: m.vol ?? 1, src: `cl://own/${encodeURIComponent(id)}?${m.v}` }, hit: h ? { name: hitNames(id).join(', '), n: h, src: `cl://snd/${encodeURIComponent(id)}/0?${state.hitV?.[id] || 0}` } : null }; };
function soundSet({ id, off, clip, own, vol, noHit }) { const it = item(id), m = mine(id); if (!it) return; if (own && m) m.on = true; if ((off || clip) && m) m.on = false; if (vol != null && m) m.vol = Math.max(0, Math.min(1, +vol || 0)); if (!isEx(id) && (off || clip || own)) ops.setSound({ id, sound: clip && it.audio ? it.level || 1 : 0 }); if (noHit) { hits(id).forEach(f => f.startsWith(SNDDIR) && fs.rmSync(f, { force: true })); delete state.gameSnd?.[id]; delete state.hitV?.[id]; delete state.hitN?.[id]; } if (own) state.dancers.filter(d => d.item === id && d.music).forEach(d => update(d.id, { music: false })); tellAll(); changed(); studio?.webContents.send('engine', { ev: 'library' }); return soundInfo(id); }
async function hitPick(id, files, win) { // one sound or several: with several, a different one is heard each time
  if (!files) { const r = await dialog.showOpenDialog(win, { title: 'Choose one or more sounds', properties: ['openFile', 'multiSelections'], defaultPath: app.getPath('music'), filters: SOUNDS }); win?.focus(); files = r.canceled ? [] : r.filePaths; } if (!files.length) return 0; files = files.slice(0, 20);
  fs.mkdirSync(SNDDIR, { recursive: true }); const base = `${id.replace(/[^\w-]/g, '_')}-hit`, was = hits(id), out = files.map((f, i) => { const q = path.join(SNDDIR, `${base}${i}-${Date.now().toString(36)}${path.extname(f).toLowerCase()}`); fs.copyFileSync(f, q); return q; }); (state.gameSnd ||= {})[id] = out; (state.hitN ||= {})[id] = files.map(f => path.basename(f)); (state.hitV ||= {})[id] = Date.now(); for (const f of was) if (f.startsWith(SNDDIR)) fs.rmSync(f, { force: true }); changed(); return out.length;
}
async function soundPick({ id, which, file }) {
  if (!item(id)) return; if (which === 'hit') { await hitPick(id, file ? [].concat(file) : null, studio); return soundInfo(id); } if (!file) { const r = await dialog.showOpenDialog(studio, { title: 'Choose a sound', properties: ['openFile'], defaultPath: app.getPath('music'), filters: SOUNDS }); file = r.canceled ? null : r.filePaths[0]; } if (!file) return soundInfo(id);
  fs.mkdirSync(SNDDIR, { recursive: true }); const f = `${path.basename(String(id))}-desk${path.extname(file).toLowerCase()}`; fs.copyFileSync(file, path.join(SNDDIR, f)); // a copy, so it keeps working if the original is moved
  (state.mySnd ||= {})[id] = { file: f, name: path.basename(file), on: true, vol: state.mySnd[id]?.vol ?? 1, v: Date.now() }; return soundSet({ id, own: true });
}
const facing = d => { // what one dancer needs to know. Only the first copy of a cutout makes sound, so copies don't echo
  const k = walkers.get(d.id), it = item(d.item), lead = state.dancers.find(q => q.item === d.item && !q.paused) === d;
  const m = mine(d.item), own = m?.on ? m : null;
  return { ...d, audio: !!it?.audio || !!m, snd: !!((own || it?.audio && it.sound) && !d.music), own: own ? `cl://own/${encodeURIComponent(d.item)}?${own.v}` : null, ownVol: own && !d.music && !state.hidden && lead ? own.vol ?? 1 : 0, flip: k && k.dir < 0 ? !d.flip : d.flip, sound: !own && it?.audio && it.sound && !d.music && !state.hidden && lead ? it.sound : 0 };
};
const tellAll = () => { for (const d of state.dancers) wins.get(d.id)?.webContents.send('dancer', facing(d)); };
const layerSoon = () => { if (!layerT && native && state.dancers.some(d => d.layer !== 'front' && wins.has(d.id))) layerT = setInterval(layerTick, 200); layerTick(); };
function layerTick() {
  const mine = state.hidden ? [] : state.dancers.filter(d => d.layer !== 'front' && wins.get(d.id)?.isVisible()).map(d => ({ h: BigInt(handle(wins.get(d.id))), layer: d.layer }));
  if (!native || !state.dancers.some(d => d.layer !== 'front')) { clearInterval(layerT); layerT = null; return; } if (mine.length && !drag) try { native.layers(mine, own); } catch (e) { console.error('layers', e); }
}
function lookAround() {
  const areas = screen.getAllDisplays().map(s => s.workArea); let w = [];
  if (list) try { w = list(own).map(r => { const q = (screen.screenToDipRect || ((_, r) => r)).call(screen, null, { x: r.x, y: r.y, width: r.w, height: r.h }); return { id: r.id, x: q.x, y: q.y, w: q.width, h: q.height, max: r.max }; }); } catch (e) { console.error('window list', e); list = null; }
  if (TEST && global.fakeWindows) w = global.fakeWindows;
  ground = platforms(w, areas);
}
function startWalk(d) {
  const win = wins.get(d.id); if (!win) return; const b = win.getBounds();
  walkers.set(d.id, new Walker({ x: b.x, y: b.y, w: b.width, h: b.height })); if (!walkT) { lastTick = Date.now(); lookAround(); walkT = setInterval(walkTick, 16); }
}
function stopWalk(d) { walkers.delete(d.id); const win = wins.get(d.id); if (win) { [d.x, d.y] = win.getPosition(); d.sit = true; place(d); win.webContents.send('dancer', facing(d)); } }
function walkTick() {
  const t = Date.now(), dt = (t - lastTick) / 1000; lastTick = t; if (!walkers.size) { clearInterval(walkT); walkT = null; return; } if (state.hidden) return;
  if (t - lastWin > 120) { lastWin = t; lookAround(); }
  for (const [id, k] of walkers) {
    const win = wins.get(id), d = dancer(id); if (!win || !d || win.isDestroyed() || drag?.d === d || d.paused) continue; const dir = k.dir; k.step(ground, dt);
    const x = Math.round(k.x - k.w / 2), y = Math.round(k.y - k.h); if (x !== d.x || y !== d.y) { d.x = x; d.y = y; win.setBounds({ x, y, width: k.w, height: k.h }); }
    if (dir !== k.dir) win.webContents.send('dancer', facing(d));
  }
}

// ---------- listening for the beat ----------
let ears, beat = { playing: false };
function hear() { // only while somebody is dancing to it
  const need = !state.hidden && state.dancers.some(d => d.music && wins.has(d.id));
  if (!need) { if (ears) { ears.destroy(); ears = null; } if (beat.playing) tellBeat({ playing: false }); return; }
  if (ears) { for (const d of state.dancers) if (d.music) wins.get(d.id)?.webContents.send('beat', beat); return; }
  ears = new BrowserWindow({ show: false, width: 200, height: 100, webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false } }); const me = ears;
  me.loadURL('cl://ui/ears.html').then(() => !me.isDestroyed() && me.webContents.executeJavaScript('listen()', true)).catch(() => {});
}
function tellBeat(b) { beat = b; for (const d of state.dancers) if (d.music) wins.get(d.id)?.webContents.send('beat', b); }
ipcMain.on('beat', (e, b) => { if (ears && e.sender === ears.webContents) { if (b.error) studio?.webContents.send('engine', { ev: 'note', text: b.error }); else tellBeat(b); } });

// ---------- light gun game ----------
const GAMES = { gallery: ['Shooting gallery', 'cl://ui/game.html'], brawl: ['Street brawl', 'cl://ui/arcade.html?brawl'], drive: ['Road rampage', 'cl://ui/arcade.html?drive'] };
let game = null, gameHid = false, gameKind = ''; const gameUrl = (k, join) => { const c = String(join || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5), u = GAMES[k][1]; return c ? u + (u.includes('?') ? '&' : '?') + 'join=' + c : u; };
function openGame(a) {
  const kind = GAMES[a?.kind] ? a.kind : 'gallery', url = gameUrl(kind, a?.join); if (game) { if (gameKind !== kind || a?.join) { gameKind = kind; game.loadURL(url); } game.show(); game.focus(); return; } gameKind = kind;
  const at = studio && !studio.isDestroyed() ? screen.getDisplayMatching(studio.getBounds()) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()), b = at.bounds; gameHid = !state.hidden && state.dancers.length > 0; if (gameHid) showAll(false);
  game = new BrowserWindow({ x: b.x, y: b.y, width: b.width, height: b.height, transparent: true, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false, hasShadow: false, skipTaskbar: true, alwaysOnTop: true, show: false, title: GAMES[kind][0], backgroundColor: '#00000000', icon: ICON, webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false } });
  const me = game; me.setAlwaysOnTop(true, 'screen-saver'); own.add(handle(me)); me.loadURL(url); me.once('ready-to-show', () => { me.setBounds(b); me.show(); me.focus(); if (studio) studio.minimize(); });
  me.on('closed', () => { game = null; if (gameHid) showAll(true); gameHid = false; if (studio) { studio.restore(); studio.focus(); } });
}
const gameSpots = () => { const b = game.getBounds(); lookAround(); return ground.filter(p => !p.id.startsWith('floor') && p.x1 > b.x && p.x0 < b.x + b.width && p.y > b.y && p.y < b.y + b.height).map(p => ({ x0: p.x0 - b.x, x1: p.x1 - b.x, y: p.y - b.y })); }; // the tops of open windows: good places to hide behind
const BGS = { picture: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'], video: ['mp4', 'webm', 'm4v', 'mov', 'mkv'] };
const bgInfo = () => { const f = state.gameBg; if (!f || !fs.existsSync(f)) return null; return { name: path.basename(f), video: BGS.video.includes(path.extname(f).slice(1).toLowerCase()), src: `cl://bg/${encodeURIComponent(path.basename(f))}?${Math.round(fs.statSync(f).mtimeMs)}` }; }; // the person's own backdrop, played from where it already is
const bests = () => ({ levels: state.bestL || 0, endless: state.best || 0, brawl: state.bestB || 0, drive: state.bestD || 0, carnage: state.bestC || 0 });
async function pickSnd(id) { return isFig(id) || item(id) ? hitPick(id, null, game) : 0; }
async function pickBg() { const r = await dialog.showOpenDialog(game, { title: 'Choose a background', properties: ['openFile'], defaultPath: state.gameBg ? path.dirname(state.gameBg) : app.getPath('pictures'), filters: [{ name: 'Pictures and videos', extensions: [...BGS.picture, ...BGS.video] }] }); if (!r.canceled && r.filePaths[0]) { state.gameBg = r.filePaths[0]; save(); } game?.focus(); return bgInfo(); }
ipcMain.handle('game', (e, op, a) => {
  if (!game || e.sender !== game.webContents) return null;
  if (op === 'info') { const L = library().filter(i => i.ready); for (let i = L.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [L[i], L[j]] = [L[j], L[i]]; } L.push(...examples()); return { hitV: state.hitV || {}, clips: L.map(i => ({ ex: !!i.ex, bare: !!i.ex && fs.existsSync(path.join(EXDIR, i.id, 'bare.webm')), armed: i.armed || null, fps: i.fps, voice: i.voice, id: i.id, name: i.name, w: i.w, h: i.h, sound: i.audio ? i.sound || 0 : 0, src: `cl://lib/${i.id}/clip.webm?v=${i.edited || 0}`, thumb: `cl://lib/${i.id}/thumb.png?v=${i.edited || 0}` })), best: bests(), snds: snds(), spots: gameSpots(), bg: bgInfo() }; }
  if (op === 'net') return { version: VERSION, at: process.env.CUTLOOSE_SIGNAL || '' }; if (op === 'copy') { require('electron').clipboard.writeText(String(a.text).slice(0, 20000)); return true; } if (op === 'open') { if (GAMES[a.kind]) { gameKind = a.kind; setTimeout(() => game?.loadURL(gameUrl(a.kind, a.join)), 0); } return true; }
  if (op === 'make') { setTimeout(() => { game?.close(); studio?.show(); studio?.focus(); studio?.webContents.executeJavaScript('newOne()', true).catch(() => {}); }, 0); return true; } if (op === 'bg') return pickBg(); if (op === 'spots') return gameSpots(); if (op === 'snd') return pickSnd(String(a.id)); if (op === 'score') { const k = ({ levels: 'bestL', brawl: 'bestB', drive: 'bestD', carnage: 'bestC' })[a.game] || 'best'; state[k] = Math.max(state[k] || 0, Math.floor(+a.score) || 0); save(); return bests(); } if (op === 'close') { setTimeout(() => game?.close(), 0); return true; }
});

// ---------- tray ----------
const short = v => String(v).replace(/\.0$/, '');
let tray; const loginOn = () => process.platform === 'win32' && app.isPackaged ? app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin : false;
const setLogin = v => { if (process.platform === 'win32' && app.isPackaged) app.setLoginItemSettings({ openAtLogin: v, args: ['--hidden'] }); changed(); };
function trayMenu() {
  if (!tray) return; const D = state.dancers, some = !!D.length, all = p => () => D.forEach(d => update(d.id, typeof p === 'function' ? p(d) : p)), run = D.some(d => !d.paused);
  const radio = (label, on, p) => ({ label, type: 'radio', checked: some && on, click: all(p) });
  tray.setToolTip(some ? `Cutloose, ${D.length} on your desktop` : 'Cutloose');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Cutloose', click: openStudio }, { label: 'Play a game', submenu: Object.entries(GAMES).map(([k, g]) => ({ label: g[0], click: () => openGame({ kind: k }) })) }, { type: 'separator' },
    { label: run || !some ? 'Pause' : 'Play', enabled: some, click: all({ paused: run }) },
    { label: 'Speed', enabled: some, submenu: SPEEDS.map(([l, k]) => radio(l, D.every(d => d.speed === k), { speed: k })) },
    { label: 'Size', enabled: some, submenu: SIZES.map(([l, k]) => radio(l, D.every(d => Math.abs(d.h - screenH(d) * k) < screenH(d) * .04), d => ({ h: Math.round(screenH(d) * k) }))) },
    { label: 'Where they show', enabled: some, submenu: LAYERS.map(([l, k]) => radio(l, D.every(d => d.layer === k), { layer: k })) },
    { label: state.hidden ? 'Show' : 'Hide', enabled: some, click: () => showAll(state.hidden) },
    { type: 'separator' },
    { label: 'Save position on the desktop', enabled: some, click: () => savePlaces(D) },
    { label: 'Go back to saved positions', enabled: D.some(d => d.home), click: () => goHome(D) },
    { type: 'separator' },
    ...D.slice(0, 15).map(d => ({ label: item(d.item)?.name || 'Cutout', submenu: dancerItems(d.id) })), ...(some ? [{ type: 'separator' }] : []),
    { label: 'Make everyone clickable again', visible: D.some(d => d.ghost), click: all({ ghost: false }) },
    { label: `Bring back ${lastBin && item(lastBin.item)?.name}`, visible: !!lastBin && !!item(lastBin.item), click: () => { const { id: _, item: i, ...r } = lastBin; lastBin = null; const x = r.x; addDancer(i, { ...r, x: x - 80 }); } },
    { label: 'Delete everyone from the desktop', enabled: some, click: () => [...D].forEach(d => removeDancer(d.id)) },
    { label: 'Start with Windows', type: 'checkbox', checked: loginOn(), click: m => setLogin(m.checked) },
    { type: 'separator' },
    { label: `Restart to update to ${short(up.S.version)}`, visible: up.S.st === 'ready', click: restart }, { label: `Get version ${short(up.S.version)}`, visible: up.S.st === 'installer', click: () => shell.openExternal(up.page) },
    { label: `Cutloose ${short(VERSION)}`, enabled: false },
    { label: 'Exit', click: () => app.quit() },
  ]));
}

// ---------- studio ----------
let studio;
function openStudio() {
  if (studio) { if (studio.isMinimized()) studio.restore(); studio.show(); studio.focus(); return; }
  studio = new BrowserWindow({ width: 1280, height: 840, minWidth: 940, minHeight: 640, backgroundColor: '#0e3a37', title: 'Cutloose', icon: ICON, autoHideMenuBar: true, show: false, webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  studio.removeMenu(); studio.loadURL('cl://ui/studio.html'); studio.once('ready-to-show', () => studio.show());
  studio.on('close', async e => { if (!unsaved || TEST) return; e.preventDefault(); if (await askLeave()) { unsaved = false; studio?.close(); } });
  studio.on('closed', () => { studio = null; call('cancel').catch(() => {}); call('close').catch(() => {}); if (!state.dancers.length) app.quit(); });
}

let unsaved = false;
async function askLeave() {
  if (TEST) return true; // true when it is fine to go
  if (!unsaved) return true;
  const { response } = await dialog.showMessageBox(studio, { type: 'question', message: 'Save your changes first?', detail: 'You can carry on with a saved project any time.', buttons: ['Save', 'Don’t save', 'Cancel'], defaultId: 0, cancelId: 2 });
  if (response === 2) return false; if (response === 1) return true; try { return await studio.webContents.executeJavaScript('save()'); } catch { return false; }
}
const PROJ = [{ name: 'Cutloose project', extensions: ['cutloose'] }], isProj = f => /\.cutloose$/i.test(f || '');
const recent = f => { state.recent = [f, ...(state.recent || []).filter(r => r !== f)].slice(0, 6); changed(); };
const openFromArgs = a => { const f = a.slice(1).find(x => isProj(x) && fs.existsSync(x)); if (!f) return; openStudio(); const go = () => studio?.webContents.send('engine', { ev: 'open', file: f }); studio.webContents.isLoading() ? studio.webContents.once('did-finish-load', () => setTimeout(go, 400)) : go(); };

// ---------- requests from the windows ----------
const VIDEO = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'wmv', 'mpg', 'mpeg', 'ts', 'm2ts', 'flv', 'gif', '3gp'];
const PHOTO = ['jpg', 'jpeg', 'jfif', 'png', 'webp', 'avif', 'bmp', 'heic', 'heif'], isPhoto = f => PHOTO.includes(path.extname(f || '').slice(1).toLowerCase());
const ENGINE_OPS = new Set(['probe', 'grab', 'prepare', 'embed', 'pick', 'warm', 'track', 'alpha', 'setAlpha', 'brush', 'deletePiece', 'tidy', 'undoEdit', 'problems', 'scan', 'issueMask', 'fixIssues', 'outFrame', 'testCard', 'clearShot', 'startOver', 'render', 'cancel', 'close']);
const ops = {
  library: shown, desk: deskInfo, showExamples: ({ on }) => { state.examples = !!on; changed(); },
  async open() { const r = await dialog.showOpenDialog(studio, { title: 'Choose a video or photo', properties: ['openFile'], filters: [{ name: 'Videos and photos', extensions: [...VIDEO, ...PHOTO] }, { name: 'Videos', extensions: VIDEO }, { name: 'Photos', extensions: PHOTO }, { name: 'All files', extensions: ['*'] }] }); return r.filePaths[0]; },
async photoRead({ file }) { // the picture's bytes for the editor. iPhone photos are converted first
    if (!isPhoto(file)) throw new Error('That isn’t a photo Cutloose can open.'); if (fs.statSync(file).size > 200e6) throw new Error('That photo is too big to open.'); const b = fs.readFileSync(file); if (b.toString('latin1', 4, 8) !== 'ftyp' || b.toString('latin1', 8, 12).startsWith('avi')) return new Uint8Array(b);
    const t = path.join(TEMP, 'heic-' + Date.now() + '.png'); try { await call('heic', { src: file, dest: t }); return new Uint8Array(fs.readFileSync(t)); } finally { fs.rmSync(t, { force: true }); }
  },
  async photoUse({ data, w, h, clear }) { const t = path.join(TEMP, 'photo-' + Date.now() + '.png'); try { fs.writeFileSync(t, data); return await call('preparePhoto', { file: t, w, h, clear }); } finally { fs.rmSync(t, { force: true }); } },
  async keep({ id, name, webm, thumb, w, h, frames, fps, ui, audio }) { // finished: new cutout, or new version of an old one
    const old = id && item(id); if (!old) id = Date.now().toString(36); const dir = itemDir(id); fs.mkdirSync(dir, { recursive: true });
    await call('saveProject', { dest: path.join(dir, 'project'), ui }); for (const f of ['plain.webm', 'pose.json']) fs.rmSync(path.join(dir, f), { force: true });
    fs.copyFileSync(webm, path.join(dir, 'clip.webm')); fs.copyFileSync(thumb, path.join(dir, 'thumb.png'));
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ name: String(name || 'Untitled').slice(0, 80), w, h, frames, fps, audio: !!audio, sound: audio && ui.sound ? old?.sound || 1 : 0, made: old?.made || Date.now(), edited: Date.now() }));
    for (const d of state.dancers) if (d.item === id) { if (wins.has(d.id)) { place(d); const k = walkers.get(d.id), b = wins.get(d.id).getBounds(); if (k) { k.w = b.width; k.h = b.height; } wins.get(d.id).webContents.send('dancer', { ...facing(d), src: srcOf(d) }); } else spawnDancer(d); }
    if (old?.dress?.items?.length) dressAgain(id, old.dress).catch(e => console.error('dress', e)); return id;
  },
  async draft({ id, name, ui, picks }) { // save without finishing
    const old = id && item(id); if (!old) id = Date.now().toString(36); const dir = itemDir(id); fs.mkdirSync(dir, { recursive: true });
    await call('saveProject', { dest: path.join(dir, 'project'), ui, picks }); if (!old?.ready) await call('still', { dest: path.join(dir, 'thumb.png') });
    const { id: _, ready, project, ...keepMeta } = old || {}; fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ made: Date.now(), ...keepMeta, name: String(name || 'Untitled').slice(0, 80), unfinished: true })); return id;
  },
  async edit({ id }) { const it = item(id); if (!it) throw new Error('That cutout is gone.'); const r = it.project ? await call('loadProject', { from: path.join(itemDir(id), 'project') }) : await call('fromClip', { src: plainOf(it), ...(it.plain || { w: it.w, h: it.h }), fps: it.fps, frames: it.frames }); return { ...r, name: it.name, rebuilt: !it.project }; },
  async openProject({ file }) {
    if (!file) { const r = await dialog.showOpenDialog(studio, { title: 'Open a project', properties: ['openFile'], filters: PROJ, defaultPath: app.getPath('documents') }); file = r.filePaths[0]; } if (!file) return;
    if (!fs.existsSync(file)) { state.recent = state.recent.filter(r => r !== file); changed(); throw new Error('That project file has been moved or deleted.'); }
    const r = await call('openFile', { file }); recent(file); return { ...r, file, name: r.ui.name || path.basename(file, path.extname(file)) };
  },
  async askProjectPath({ name }) { if (process.env.CUTLOOSE_EXPORT) return path.join(process.env.CUTLOOSE_EXPORT, name + '.cutloose'); const r = await dialog.showSaveDialog(studio, { title: 'Save project', defaultPath: path.join(app.getPath('documents'), (name.replace(/[<>:"/\\|?*]/g, ' ').trim() || 'cutout') + '.cutloose'), filters: PROJ }); return r.canceled ? null : isProj(r.filePath) ? r.filePath : r.filePath + '.cutloose'; },
  async saveProjectFile({ file, ui, picks }) { if (!isProj(file)) throw new Error('Choose a name ending in .cutloose'); await call('saveFile', { file, ui, picks }); recent(file); return file; },
  playGame: openGame, leave: askLeave, unsaved: ({ on }) => { unsaved = !!on; },
  rename({ id, name }) { name = String(name).trim().slice(0, 60); if (!name) return item(id)?.name; if (isEx(id)) { (state.names ||= {})[id] = name; changed(); return name; } const f = path.join(itemDir(id), 'meta.json'), m = JSON.parse(fs.readFileSync(f)); m.name = name; fs.writeFileSync(f, JSON.stringify(m)); changed(); return name; },
  async remove({ id }) {
    const it = item(id); if (!it || isEx(id)) return false;
    if (!TEST) { const r = await dialog.showMessageBox(studio, { type: 'question', buttons: ['Delete', 'Keep it'], defaultId: 1, cancelId: 1, message: `Delete “${it.name}”?`, detail: 'Any copies on your desktop go too. The original video is not touched.' }); if (r.response) return false; }
    state.dancers.filter(d => d.item === id).forEach(d => removeDancer(d.id)); fs.rmSync(itemDir(id), { recursive: true, force: true }); const m = mine(id); if (m) fs.rmSync(path.join(SNDDIR, m.file), { force: true }); hits(id).forEach(f => f.startsWith(SNDDIR) && fs.rmSync(f, { force: true })); for (const k of ['mySnd', 'gameSnd', 'hitV', 'hitN']) delete state[k]?.[id]; save(); return true;
  },
  async export({ id, kind, look }) {
    const it = item(id), name = it.name.replace(/[<>:"/\\|?*]/g, ' ').trim() || 'cutout', src = path.join(itemDir(id), 'clip.webm');
    const label = { webm: 'Transparent WebM video', mov: 'Transparent ProRes video', gif: 'Animated GIF', webp: 'Animated WebP', exe: 'Program that runs by itself' }[kind];
    let dest = process.env.CUTLOOSE_EXPORT && path.join(process.env.CUTLOOSE_EXPORT, name + (kind === 'png' ? '' : '.' + kind));
    if (!dest && kind === 'png') { const r = await dialog.showOpenDialog(studio, { title: 'Choose where to put the folder of frames', properties: ['openDirectory', 'createDirectory'] }); if (!r.filePaths[0]) return; dest = path.join(r.filePaths[0], name + ' frames'); }
    if (!dest) { const r = await dialog.showSaveDialog(studio, { title: 'Save a copy', defaultPath: path.join(app.getPath(kind === 'exe' ? 'desktop' : 'videos'), name + '.' + kind), filters: [{ name: label, extensions: [kind] }] }); if (r.canceled) return; dest = r.filePath; }
    if (kind === 'exe') { // carry over how it looks on the desktop right now
      const d = look || state.dancers.find(q => q.item === id) || { h: Math.min(it.h, Math.round(screen.getPrimaryDisplay().workArea.height * .42)), speed: 1, opacity: 1, flip: false }, big = d.h * Math.max(1, it.w / it.h) * screen.getPrimaryDisplay().scaleFactor;
      look = { h: d.h, speed: d.speed, opacity: d.opacity, flip: d.flip, layer: d.layer || state.layer, name: it.name, big, audio: !!it.audio || !!mine(id), sound: mine(id)?.on ? 2 : it.sound, wav: mine(id)?.on ? path.join(SNDDIR, mine(id).file) : null };
    }
    await call('convert', { src, kind, dest, look, sound: !!(it.audio && it.sound), own: mine(id)?.on ? path.join(SNDDIR, mine(id).file) : null }); if (!TEST) shell.showItemInFolder(dest); return dest;
  },
  add: ({ id }) => addDancer(id), send: ({ id }) => removeDancer(id), show: ({ on }) => showAll(on), tune: ({ id, patch }) => { const ok = {}; for (const k of ['h', 'flip', 'speed', 'opacity', 'layer', 'paused', 'ghost', 'sit', 'music', 'walk']) if (k in patch) ok[k] = patch[k]; update(id, ok); },
  everyone({ key, on }) { if (!['music', 'walk', 'layer'].includes(key)) return; const v = key === 'layer' ? (on ? 'polite' : 'front') : !!on; state[key] = v; state.dancers.forEach(d => update(d.id, { [key]: v })); changed(); },
  setSound({ id, sound }) { if (isEx(id)) return 0; const f = path.join(itemDir(id), 'meta.json'), j = JSON.parse(fs.readFileSync(f)); if (j.sound) j.level = j.sound; j.sound = Math.max(0, Math.min(1, +sound || 0)); fs.writeFileSync(f, JSON.stringify(j)); if (j.sound) state.dancers.filter(d => d.item === id && d.music).forEach(d => update(d.id, { music: false })); tellAll(); studio?.webContents.send('engine', { ev: 'library' }); return j.sound; },
  upCheck: () => { up.check(true); }, upAuto({ on }) { state.autoUpdate = !!on; changed(); if (on) up.check(); }, upNow: restart, upPage: () => shell.openExternal(up.page), news: () => up.news(),
  quit({ window }) { if (window) studio?.close(); else setImmediate(() => app.quit()); return true; },
  record, openLink, openDress: a => openDress(a), dressInit, dressScan, dressFollow: async a => { await ready4(a.id); return call('dressFollow', a); }, dressSave, armAll, soundInfo: ({ id }) => soundInfo(id), soundPick, soundSet,
  log: () => shell.showItemInFolder(path.join(DATA, 'engine.log')),
  setDevice({ device }) { state.device = device; changed(); return call('settings', { device }); }, setLogin: ({ on }) => setLogin(on),
};
// ---------- dressing up ----------
const plainOf = it => { const p = path.join(itemDir(it.id), 'plain.webm'); return fs.existsSync(p) ? p : path.join(itemDir(it.id), 'clip.webm'); }, sizePlain = it => it.plain || { w: it.w, h: it.h };
function openDress({ id }) {
  if (!item(id)?.ready) return; if (dressWin) { dressWin.loadURL('cl://ui/dress.html?id=' + encodeURIComponent(id)); dressWin.show(); dressWin.focus(); return; }
  dressWin = new BrowserWindow({ width: 1320, height: 900, minWidth: 980, minHeight: 700, backgroundColor: '#0e3a37', title: 'Dress up', icon: ICON, autoHideMenuBar: true, show: false, webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  dressWin.removeMenu(); dressWin.loadURL('cl://ui/dress.html?id=' + encodeURIComponent(id)); dressWin.once('ready-to-show', () => dressWin?.show()); dressWin.on('closed', () => { dressWin = null; shutDress().catch(() => {}); });
}
const poseFile = id => path.join(itemDir(id), 'pose.json');
let worn = '', wornN = 0; async function ready4(id) { // the engine holds one clip at a time: make sure it is this one
  const it = item(id); if (!it?.ready) throw new Error('That cutout is gone.'); const z = sizePlain(it), src = plainOf(it), key = [src, fs.statSync(src).mtimeMs].join(); if (worn !== key) { worn = ''; wornN = (await call('dressOpen', { src, ...z, fps: it.fps })).n; worn = key; } return it; }
async function dressInit({ id }) { worn = ''; const it = await ready4(id), z = sizePlain(it), src = plainOf(it), n = wornN; return { id, name: it.name, ex: !!it.ex, ...z, n, fps: it.fps, src: `cl://lib/${id}/${path.basename(src)}?v=${it.edited || 0}`, items: it.dress?.items || [], follow: it.dress?.follow || {} }; }
async function dressScan({ id }) { let p; try { p = JSON.parse(fs.readFileSync(poseFile(id))); if (p.v === 1) return p; } catch {} await ready4(id); p = { v: 1, ...await call('dressScan') }; if (!isEx(id)) try { fs.writeFileSync(poseFile(id), JSON.stringify(p)); } catch {} return p; }
async function dressSave({ id, items, follow, asNew }) { // the clip without anything on is kept beside it, so it can always be changed or undone
  let it = item(id); if (!it?.ready) throw new Error('That cutout is gone.'); items = (items || []).slice(0, 24); if (it.ex) asNew = true; if (asNew && !items.length) throw new Error('Put something on first.');
  const pose = await dressScan({ id }); await ready4(id); const z = sizePlain(it), src = plainOf(it); if (asNew) { const nid = Date.now().toString(36), nd = path.join(LIB, nid); fs.mkdirSync(nd, { recursive: true }); fs.copyFileSync(src, path.join(nd, 'plain.webm')); fs.copyFileSync(src, path.join(nd, 'clip.webm')); fs.copyFileSync(path.join(itemDir(id), 'thumb.png'), path.join(nd, 'thumb.png')); fs.writeFileSync(path.join(nd, 'pose.json'), JSON.stringify(pose)); const { id: _, ready, project, ex, unfinished, dress, armed, plain, ...m } = it; fs.writeFileSync(path.join(nd, 'meta.json'), JSON.stringify({ sound: 0, ...m, ...z, plain: z, name: (it.name + ' dressed up').slice(0, 80), made: Date.now() })); id = nid; it = item(id); }
  const dir = itemDir(id), clip = path.join(dir, 'clip.webm'), plain = path.join(dir, 'plain.webm'), mf = path.join(dir, 'meta.json'), oldH = it.h; let m;
  if (!items.length) { if (!fs.existsSync(plain)) return id; await swap(plain, clip); fs.rmSync(plain, { force: true }); m = JSON.parse(fs.readFileSync(mf)); Object.assign(m, z); delete m.plain; delete m.dress; delete m.armed; await call('dressThumb', { src: clip, dest: path.join(dir, 'thumb.png') }); }
  else { const out = path.join(TEMP, 'dressed-' + Date.now() + '.webm'), r = await call('dressBake', { items, pose, follow, dest: out, thumb: path.join(TEMP, 'dressed.png') }); if (!fs.existsSync(plain)) fs.copyFileSync(clip, plain); await swap(out, clip); fs.copyFileSync(path.join(TEMP, 'dressed.png'), path.join(dir, 'thumb.png')); fs.rmSync(out, { force: true }); m = JSON.parse(fs.readFileSync(mf)); Object.assign(m, { w: r.w, h: r.h, plain: z, dress: { items, follow: follow || {} }, armed: r.armed }); if (!r.armed) delete m.armed; }
  m.edited = Date.now(); fs.writeFileSync(mf, JSON.stringify(m)); const k = m.h / oldH; // a tall hat makes the picture taller, not the person smaller
  if (state.homes?.[id]) state.homes[id].h = Math.round(state.homes[id].h * k); for (const d of state.dancers) if (d.item === id) { d.h = Math.round(d.h * k); if (wins.has(d.id)) { place(d); const w = walkers.get(d.id), b = wins.get(d.id).getBounds(); if (w) { w.w = b.width; w.h = b.height; } wins.get(d.id).webContents.send('dancer', { ...facing(d), src: srcOf(d) }); } } changed(); studio?.webContents.send('engine', { ev: 'library' }); return id;
}
async function swap(from, to) { for (let i = 0; ; i++) try { return fs.copyFileSync(from, to); } catch (e) { if (i > 12) throw e; await new Promise(r => setTimeout(r, 150)); } } // Windows may still be playing it
async function dressAgain(id, dress) { await dressSave({ id, items: dress.items, follow: {} }); if (!dressWin) await shutDress(); }
const shutDress = () => { worn = ''; return call('dressClose'); };
async function armAll() { // everybody with hands gets something to hold
  const GEAR = require('./ui/gear-art.js'), W = Object.keys(GEAR).filter(k => GEAR[k].at === 'hand' && !['bazooka', 'water'].includes(k)), L = library().filter(i => i.ready && !i.armed); if (!L.length) return { done: 0, left: [] };
  if (!TEST) { const r = await dialog.showMessageBox(studio, { type: 'question', buttons: ['Arm them', 'Cancel'], defaultId: 0, cancelId: 1, message: `Give ${L.length === 1 ? 'your cutout' : `all ${L.length} cutouts`} a weapon?`, detail: 'Each one gets a random gun or blade. Anything without hands is skipped. You can change it or take it off again in Dress up.' }); if (r.response) return null; }
  let done = 0; const left = []; try { for (const [i, it] of L.entries()) { arming = { ev: 'arming', name: it.name, k: i + 1, of: L.length }; const F = require('./ui/fit.js'); const pose = await dressScan({ id: it.id }); if (!pose.found) { left.push(it.name); continue; } await dressSave({ id: it.id, items: [...(it.dress?.items || []), { k: W[Math.floor(Math.random() * W.length)], hand: F.rig(pose).best || 'R' }], follow: it.dress?.follow }); done++; } } finally { arming = null; if (!dressWin) shutDress().catch(() => {}); studio?.webContents.send('engine', { ev: 'arming', end: true }); } return { done, left };
}
// ---- recording from the screen: a see-through sheet on every display to draw the box on, then only the chosen one stays
let recs = [], recW = null, recF = null, recName = ''; const recDir = () => path.join(app.getPath('videos'), 'Cutloose recordings'), fromRec = e => recs.find(w => !w.isDestroyed() && w.webContents === e.sender);
function recEnd() { globalShortcut.unregister('F9'); for (const w of recs) if (!w.isDestroyed()) w.destroy(); recs = []; recW = null; if (recF) { try { fs.closeSync(recF.fd); } catch {} recF = null; } for (const w of wins.values()) w.setContentProtection(false); studio?.show(); studio?.focus(); }
const recOps = {
  recMine: (a, w) => { for (const q of recs) if (q !== w && !q.isDestroyed()) q.destroy(); recs = [w]; }, recCancel: () => recEnd(), recSolid: ({ on }, w) => w.setIgnoreMouseEvents(!on, { forward: true }),
  recFail: ({ why }) => { recEnd(); studio?.webContents.send('engine', { ev: 'note', text: 'The screen could not be recorded. ' + why }); },
  recLive: (a, w) => { recW = w; const f = path.join(TEMP, 'rec-' + Date.now() + '.raw'); recF = { f, fd: fs.openSync(f, 'w') }; w.setIgnoreMouseEvents(true, { forward: true }); w.setFocusable(false); w.webContents.executeJavaScript('redraw()').catch(() => {}); },
  recPhoto: ({ data }) => { recEnd(); try { const dir = path.join(app.getPath('pictures'), 'Cutloose photos'); fs.mkdirSync(dir, { recursive: true }); const d = new Date(), p = n => String(n).padStart(2, '0'), out = path.join(dir, `Photo ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}.png`); fs.writeFileSync(out, data); studio?.webContents.send('engine', { ev: 'rec', file: out, photo: true }); } catch (x) { studio?.webContents.send('engine', { ev: 'rec', error: x.message, photo: true }); } },
  recChunk: ({ data }) => { if (recF) fs.writeSync(recF.fd, data); },
  recDone: async box => { const f = recF?.f; recEnd(); if (!f) return; const go = m => studio?.webContents.send('engine', m); go({ ev: 'rec', on: true }); try { fs.mkdirSync(recDir(), { recursive: true }); const d = new Date(), p = n => String(n).padStart(2, '0'), out = path.join(recDir(), `Recording ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}.webm`); await call('recFinish', { src: f, dest: out, box }); go({ ev: 'rec', file: out }); } catch (x) { go({ ev: 'rec', error: x.message }); } finally { fs.rmSync(f, { force: true }); } },
};
async function record() {
  if (recs.length) return; studio?.hide(); for (const w of wins.values()) w.setContentProtection(true); const here = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  for (const d of screen.getAllDisplays()) { const w = new BrowserWindow({ ...d.bounds, frame: false, transparent: true, resizable: false, movable: false, minimizable: false, skipTaskbar: true, show: false, hasShadow: false, fullscreenable: false, enableLargerThanScreen: true, webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false } }); w.disp = d; w.setAlwaysOnTop(true, 'screen-saver'); w.setContentProtection(true); recs.push(w); w.loadURL('cl://ui/rec.html'); w.once('ready-to-show', () => { if (w.isDestroyed()) return; w.setBounds(d.bounds); w.show(); if (d.id === here.id) w.focus(); }); w.on('closed', () => { if (recW === w) recEnd(); }); }
  globalShortcut.register('F9', () => recW && !recW.isDestroyed() && recW.webContents.executeJavaScript('stopRec()').catch(() => {}));
}
async function openLink({ url }) { // a link straight to a video or GIF file
  let u; try { u = new URL(String(url).trim()); } catch { throw new Error('That doesn’t look like a link.'); } if (!/^https?:$/.test(u.protocol)) throw new Error('That doesn’t look like a web link.');
  const page = 'That link is a web page, not a video file. For YouTube and other sites, play the video and use Capture from my screen.'; if (/(^|\.)(youtube\.com|youtu\.be)$/.test(u.hostname)) throw new Error(page); let r; try { r = await net.fetch(u.href); } catch { throw new Error('That link could not be reached.'); } if (!r.ok) throw new Error(`That link could not be opened (error ${r.status}).`);
  const type = (r.headers.get('content-type') || '').split(';')[0].trim(), ex = path.extname(u.pathname).slice(1).toLowerCase(), good = VIDEO.includes(ex), kind = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'image/gif': 'gif', 'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi', 'video/mpeg': 'mpg', 'video/ogg': 'mkv' }[type] || (good && !/^text\//.test(type) ? ex : null); if (!kind) { r.body?.cancel().catch(() => {}); throw new Error(page); }
  fs.mkdirSync(recDir(), { recursive: true }); const name = (decodeURIComponent(path.basename(u.pathname, path.extname(u.pathname))).replace(/[^\p{L}\d ._-]/gu, ' ').trim().slice(0, 60) || 'Video'), max = 4e9, total = +r.headers.get('content-length') || 0; if (total > max) throw new Error('That video is too big to open from a link.'); let dest = path.join(recDir(), `${name}.${kind}`); for (let i = 2; fs.existsSync(dest); i++) dest = path.join(recDir(), `${name} ${i}.${kind}`); const fd = fs.openSync(dest, 'w'); let got = 0;
  try { for await (const c of r.body) { fs.writeSync(fd, c); got += c.length; if (got > max) throw new Error('That video is too big to open from a link.'); studio?.webContents.send('engine', { ev: 'link', got, total }); } } catch (x) { fs.closeSync(fd); fs.rmSync(dest, { force: true }); throw new Error(/too big/.test(x.message) ? x.message : 'The connection dropped before the video finished.'); } fs.closeSync(fd); return dest;
}
const fromStudio = e => studio && e.sender === studio.webContents || dressWin && e.sender === dressWin.webContents;
ipcMain.handle('do', async (e, op, args) => {
  const rw = fromRec(e); if (rw) { try { return { data: await recOps[op]?.(args || {}, rw) }; } catch (x) { return { error: String(x.message || x) }; } } if (!fromStudio(e)) throw new Error('no');
  try { if (op === 'cancel') return { data: await call('cancel') }; if (ops[op]) return { data: await ops[op](args || {}) }; if (ENGINE_OPS.has(op)) return { data: await call(op, args) }; throw new Error('Unknown request'); }
  catch (x) { return { error: String(x.message || x) }; }
});
const whose = e => [...wins].find(([, w]) => w.webContents === e.sender)?.[0];
ipcMain.handle('me', e => { const d = dancer(whose(e)); return d && { ...facing(d), src: srcOf(d) }; });
const srcOf = d => `cl://lib/${d.item}/clip.webm?v=${item(d.item)?.edited || 0}`;
ipcMain.on('solid', (e, on) => { const id = whose(e), d = dancer(id); if (d && !d.ghost && !drag && !(on && hot && hot !== id)) { hotGrip = on && /^[ns][we]$/.test(on) ? on : null; setHot(id, !!on); if (on) grab(); } });
ipcMain.on('menu', e => { const id = whose(e) || bar?.id; if (id) dancerMenu(id); });
ipcMain.on('wheel', (e, up) => { const id = whose(e), d = dancer(id); if (d) update(id, { h: Math.max(60, Math.min(2400, Math.round(d.h * (up ? 1.06 : 1 / 1.06)))) }); });
let drag, lastClick = 0;
function endDrag() {
  if (!drag) return; clearInterval(drag.t); const { d, win, size, far, resize } = drag; drag = null; if (win.isDestroyed()) return; if (resize) win.setResizable(false); if (far) [d.x, d.y] = win.getPosition();
  const k = walkers.get(d.id); if (k && resize) { k.w = size[0]; k.h = size[1]; } if (k && far) { k.x = d.x + k.w / 2; k.y = d.y + k.h; k.fall(0); } else if (far) d.sit = Math.abs(d.y + size[1] - floorOf(d, ...size)) < 2; // it stays exactly where it was let go
  changed();
}
function startDrag(id, c = screen.getCursorScreenPoint()) {
  if (drag) return; const d = dancer(id), win = wins.get(id); if (!d || !win || win.isDestroyed()) return;
  hideBar(); const b = win.getBounds(), size = sizeOf(d, item(d.item));
  drag = { d, win, size, far: false, t: setInterval(() => {
    if (!drag || win.isDestroyed()) return endDrag(); if (native?.pressed && !native.pressed()) return endDrag();
    const p = screen.getCursorScreenPoint(); if (!drag.far && Math.hypot(p.x - c.x, p.y - c.y) < 4) return; drag.far = true;
    const x = b.x + p.x - c.x, y = b.y + p.y - c.y, f = floorOf({ x, y }, ...size); win.setBounds({ x, y: Math.abs(y + size[1] - f) < 14 ? f - size[1] : y, width: size[0], height: size[1] });
  }, 8) };
}
// pull a corner: the opposite corner stays put and the shape never distorts
function startResize(id, grip) {
  if (drag) return; const d = dancer(id), win = wins.get(id), it = d && item(d.item); if (!it || !win || win.isDestroyed()) return;
  hideBar(); const b = win.getBounds(), c = screen.getCursorScreenPoint(), left = grip.includes('w'), up = grip.includes('n'), ax = left ? b.x + b.width : b.x, ay = up ? b.y + b.height : b.y, ox = c.x - (left ? b.x : b.x + b.width), oy = c.y - (up ? b.y : b.y + b.height); win.setResizable(true);
  drag = { d, win, size: [b.width, b.height], far: false, resize: true, t: setInterval(() => {
    if (!drag || win.isDestroyed()) return endDrag(); if (native?.pressed && !native.pressed()) return endDrag();
    const p = screen.getCursorScreenPoint(), w = Math.abs(p.x - ox - ax), h = Math.abs(p.y - oy - ay), H = Math.max(60, Math.min(2400, Math.max(h, w * it.h / it.w))); if (Math.abs(H - d.h) < .5) return; drag.far = true; d.h = Math.round(H); const [W1, H1] = sizeOf(d, it); drag.size = [W1, H1];
    win.setBounds({ x: Math.round(left ? ax - W1 : ax), y: Math.round(up ? ay - H1 : ay), width: W1, height: H1 });
  }, 12) };
}
ipcMain.on('grip', (e, g) => { if (/^[ns][we]$/.test(g)) startResize(whose(e), g); });
ipcMain.on('drag', (e, on) => { if (on) startDrag(whose(e)); else if (drag && !native?.pressed) endDrag(); });
// The mouse is watched from here, because Windows does not reliably pass it on to click-through windows
let hot = null, hotGrip = null, wasDown = false, overNow = new Set();
let pushed = null, press0 = null, bar = null, lastBin = null, lastPress = 0;
function press(id, what) { if (Date.now() - lastPress < 400) return; lastPress = Date.now(); const d = dancer(id); if (!d) return; what === 'trash' ? toBin(id) : what === 'edit' ? openEdit(d.item) : what === 'sound' ? flipSound(d) : what === 'pause' && update(id, { paused: !d.paused }); barLook(); } // the click can arrive by two routes; act once
function flipSound(d) { const it = item(d.item), m = mine(d.item); if (m && (m.on || !(it?.audio && it.sound))) { m.on = d.music ? true : !m.on; if (m.on && d.music) update(d.id, { music: false }); tellAll(); changed(); studio?.webContents.send('engine', { ev: 'library' }); return; } if (it?.audio) ops.setSound({ id: it.id, sound: it.sound && !d.music ? 0 : it.sound || it.level || 1 }); } // comes back at the volume it had
function toBin(id) { const d = dancer(id); if (!d) return; lastBin = { ...d }; removeDancer(id); } // off the desktop only: the cutout stays in the library
ipcMain.on('button', (e, what) => { if (bar?.id && e.sender === bar.win.webContents) press(bar.id, what); });
// ---- the bar of buttons: its own little window beside the cutout, so the cutout itself is all for grabbing
const within = (p, b) => p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height;
function hideBar() { if (!bar) return; bar.id = null; pushed = null; if (!bar.win.isDestroyed()) bar.win.hide(); }
function barLook() { const d = bar?.id && dancer(bar.id); if (d) { const f = facing(d); bar.win.webContents.send('bar', { paused: !!d.paused, snd: f.snd, audio: f.audio }); } }
function showBar(id) {
  const W = CELL * BAR.length, H = CELL; if (!bar) {
    const w = new BrowserWindow({ width: W, height: H, transparent: true, frame: false, resizable: false, hasShadow: false, skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false, minimizable: false, maximizable: false, fullscreenable: false, title: 'Cutloose buttons', backgroundColor: '#00000000', webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false } });
    w.setAlwaysOnTop(true, 'screen-saver'); own.add(handle(w)); bar = { win: w, id: null, until: 0 }; w.loadURL('cl://ui/bar.html'); w.webContents.on('did-finish-load', barLook);
  }
  const b = wins.get(id).getBounds(), a = screen.getDisplayMatching(b).workArea, x = Math.round(Math.max(a.x, Math.min(a.x + a.width - W, b.x + b.width / 2 - W / 2))), mid = Math.round(Math.max(a.y, Math.min(a.y + a.height - H, b.y + b.height / 2 - H / 2)));
  const spots = [[x, b.y - H - 3], [x, b.y + b.height + 3], [b.x + b.width + 3, mid], [b.x - W - 3, mid]], at = spots.find(([X, Y]) => X >= a.x && X + W <= a.x + a.width && Y >= a.y && Y + H <= a.y + a.height) || [x, a.y]; // above it, else below, else beside
  bar.id = id; bar.at = { x: at[0], y: at[1], width: W, height: H }; bar.box = b; bar.until = Date.now() + 900; barLook(); bar.win.setBounds(bar.at); bar.win.showInactive();
}
function grab() { // the button went down on a cutout: start moving it, even if the pointer had only just arrived
  if (!press0 || drag || !hot || !native?.under) return; const u = native.under(), id = u === handle(wins.get(hot)) ? hot : [...wins].find(([k, w]) => handle(w) === u && !dancer(k)?.ghost)?.[0]; if (!id) return; const p = press0; press0 = null; id === hot && hotGrip ? startResize(id, hotGrip) : startDrag(id, p);
}
function mouseTick() {
  if (drag) return; if (state.hidden || game || !wins.size) { if (bar?.id) hideBar(); return; } const p = screen.getCursorScreenPoint(), t = Date.now(), down = native?.pressed ? native.pressed() : false, edge = down && !wasDown; wasDown = down;
  if (bar?.id) {
    const on = within(p, bar.at) ? barButton(p.x - bar.at.x, p.y - bar.at.y) : null, box = wins.get(bar.id)?.getBounds(); if (on !== bar.on) { bar.on = on; bar.win.webContents.send('mouse', { on }); }
    if (on || box && within(p, box)) bar.until = t + 900; if (edge && on) pushed = on; if (pushed && !down) { const w = pushed; pushed = null; if (w === on) press(bar.id, w); }
    if (!bar?.id) return; if (t > bar.until || !box) hideBar(); else if (box.x !== bar.box.x || box.y !== bar.box.y || box.width !== bar.box.width || box.height !== bar.box.height) { if (!on) showBar(bar.id); } if (on) { press0 = null; if (hot) setHot(hot, false); return; }
  }
  const over = state.dancers.filter(d => !d.ghost && wins.has(d.id)).reverse().map(d => [d, wins.get(d.id).getBounds()]).filter(([, b]) => within(p, b));
  const ids = new Set(over.map(([d]) => d.id)); for (const id of overNow) if (!ids.has(id)) wins.get(id)?.webContents.send('mouse', { gone: true }); overNow = ids;
  if (hot && !over.some(([d]) => d.id === hot)) setHot(hot, false);
  if (edge) press0 = over.length ? { ...p, t } : null; else if (press0 && (!down || t - press0.t > 350)) press0 = null;
  if (!down || press0) for (const [d, b] of over) wins.get(d.id).webContents.send('mouse', { x: p.x - b.x, y: p.y - b.y, down }); grab();
  if (hot && !down && !drag && bar?.id !== hot && (!native?.under || native.under() === handle(wins.get(hot)))) showBar(hot); // not when another program is in front of it
}
function setHot(id, on) { const d = dancer(id), win = wins.get(id); if (!win || win.isDestroyed()) { if (hot === id) hot = null; return; } if (on ? hot === id : hot !== id) return; if (on && hot) setHot(hot, false); hot = on ? id : null; win.setIgnoreMouseEvents(!on || !!d?.ghost); }

app.on('second-instance', (e, argv) => { openStudio(); openFromArgs(argv); });
app.on('window-all-closed', () => { if (!state.dancers.length && !lastBin) app.quit(); }); // after a delete it stays in the tray, so it can be undone
app.on('before-quit', () => { quitting = true; saveNow(); up.good(); });
app.on('quit', () => { try { engine?.kill(); } catch {} try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {} });
app.whenReady().then(() => {
  protocol.handle('cl', req => {
    const u = new URL(req.url); if (u.host === 'snd') { const [k, n] = u.pathname.replace(/^\//, '').split('/').map(decodeURIComponent), f = hits(k)[+n || 0]; return f && fs.existsSync(f) ? serve(f, req) : new Response('', { status: 404 }); } if (u.host === 'own') { const m = mine(decodeURIComponent(path.basename(u.pathname))); return m ? serve(path.join(SNDDIR, m.file), req) : new Response('', { status: 404 }); } if (u.host === 'bg') return state.gameBg && fs.existsSync(state.gameBg) ? serve(state.gameBg, req) : new Response('', { status: 404 }); const p = path.normalize(decodeURIComponent(u.pathname)).replace(/^[\\/]+/, ''), root = { ui: path.join(__dirname, 'ui'), lib: p.startsWith('ex-') ? EXDIR : LIB, job: TEMP }[u.host];
    const f = root && path.join(root, p); if (!f || !f.startsWith(root + path.sep) || !fs.existsSync(f)) return new Response('', { status: 404 });
    return serve(f, req);
  });
  session.defaultSession.setDisplayMediaRequestHandler((req, done) => { // the PC's own sound, for our hidden listener only
    const rw = recs.find(w => !w.isDestroyed() && req.frame?.top === w.webContents.mainFrame); if (rw) return void desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).then(s => { const L = screen.getAllDisplays(), v = s.find(q => q.display_id === String(rw.disp.id)) || s[L.findIndex(d => d.id === rw.disp.id)] || s[0]; done(req.audioRequested ? { video: v, audio: 'loopback' } : { video: v }); }, () => done({}));
    if (!ears || req.frame?.top !== ears.webContents.mainFrame) return done({});
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).then(s => done({ video: s[0], audio: 'loopback' }), () => done({}));
  });
  startEngine();
  app.getGPUInfo('basic').then(g => fs.appendFileSync(path.join(DATA, 'engine.log'), 'cards ' + JSON.stringify(g.gpuDevice?.map(d => [d.vendorId, d.deviceId, d.driverVendor, d.driverVersion, d.active])) + '\n')).catch(() => {});
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 32, height: 32 })); tray.setToolTip('Cutloose'); tray.on('click', openStudio); trayMenu();
  state.dancers = state.dancers.filter(d => item(d.item)); for (const d of state.dancers) if (d.home && !d.walk) Object.assign(d, d.home); state.dancers.forEach(spawnDancer); setInterval(mouseTick, 15);
  screen.on('display-metrics-changed', () => state.dancers.forEach(d => d.walk || place(d))); screen.on('display-removed', () => state.dancers.forEach(d => { const it = item(d.item); keepOnScreen(d, ...sizeOf(d, it)); place(d, false); }));
  if (!process.argv.includes('--hidden') || !state.dancers.length) openStudio();
  openFromArgs(process.argv);
  if (TEST) require(TEST)({ app, call, state, wins, get studio() { return studio; }, ops });
});
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.webm': 'video/webm', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.mkv': 'video/webm', '.flac': 'audio/flac', '.svg': 'image/svg+xml' };
function serve(f, req) { // with byte ranges, which video looping needs
  const big = fs.statSync(f).size, type = MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', r = /bytes=(\d+)-(\d*)/.exec(req.headers.get('range') || '');
  const head = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'access-control-allow-origin': '*' };
  const cut = (a, b) => b - a < 32e6 ? (() => { const n = b - a + 1, q = Buffer.alloc(n), d = fs.openSync(f, 'r'); try { fs.readSync(d, q, 0, n, a); } finally { fs.closeSync(d); } return q; })() : require('stream').Readable.toWeb(fs.createReadStream(f, { start: a, end: b })); // long background films are streamed, not loaded whole
  if (!r) return new Response(big ? cut(0, big - 1) : '', { headers: { ...head, 'content-length': String(big) } });
  const a = +r[1], b = r[2] ? Math.min(+r[2], big - 1) : big - 1; if (a > b) return new Response('', { status: 416 });
  return new Response(cut(a, b), { status: 206, headers: { ...head, 'content-range': `bytes ${a}-${b}/${big}`, 'content-length': String(b - a + 1) } });
}
