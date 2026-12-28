// Where the other programs' windows are, front to back. Windows only.
const koffi = require('koffi');
const RECT = koffi.struct('CL_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
const u = koffi.load('user32.dll'), d = koffi.load('dwmapi.dll'), W = 'intptr_t';
const top = u.func('__stdcall', 'GetTopWindow', W, [W]), next = u.func('__stdcall', 'GetWindow', W, [W, 'uint32']);
const visible = u.func('__stdcall', 'IsWindowVisible', 'int', [W]), iconic = u.func('__stdcall', 'IsIconic', 'int', [W]), zoomed = u.func('__stdcall', 'IsZoomed', 'int', [W]);
const titleLen = u.func('__stdcall', 'GetWindowTextLengthW', 'int', [W]), exStyle = u.func('__stdcall', 'GetWindowLongPtrW', W, [W, 'int']);
const className = u.func('__stdcall', 'GetClassNameW', 'int', [W, koffi.out('uint16 *'), 'int']);
const dwmRect = d.func('__stdcall', 'DwmGetWindowAttribute', 'int32', [W, 'uint32', koffi.out(koffi.pointer(RECT)), 'uint32']);
const dwmInt = d.func('__stdcall', 'DwmGetWindowAttribute', 'int32', [W, 'uint32', koffi.out(koffi.pointer('int32')), 'uint32']);
const fg = u.func('__stdcall', 'GetForegroundWindow', W, []), setPos = u.func('__stdcall', 'SetWindowPos', 'int', [W, W, 'int', 'int', 'int', 'int', 'uint32']);
const PT = koffi.struct('CL_POINT', { x: 'int32', y: 'int32' }), cur = u.func('__stdcall', 'GetCursorPos', 'int', [koffi.out(koffi.pointer(PT))]), at = u.func('__stdcall', 'WindowFromPoint', W, [PT]), root = u.func('__stdcall', 'GetAncestor', W, [W, 'uint32']), key = u.func('__stdcall', 'GetAsyncKeyState', 'int16', ['int']), metric = u.func('__stdcall', 'GetSystemMetrics', 'int', ['int']);
// is the main mouse button down, and which top-level window is really under the pointer
exports.pressed = () => (key(metric(23) ? 2 : 1) & 0x8000) !== 0;
exports.under = () => { const p = {}; if (!cur(p)) return ''; const h = at(p); return h && Number(h) ? String(root(h, 2)) : ''; };
const SKIP = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'Windows.UI.Core.CoreWindow']);
const name = Buffer.alloc(256);
const cls = h => { const n = className(h, name, 120); return name.toString('utf16le', 0, n * 2); };
const place = (h, after) => setPos(h, after, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0200); // no size, no move, no focus
let lastFront = '';
// polite: directly behind the program in use, above everything else. desk: behind everything.
exports.layers = (mine, own) => {
  const f = fg(), id = String(f), app = f && Number(f) && !own.has(id) && !SKIP.has(cls(f)) ? f : 0, changed = id !== lastFront; lastFront = id;
  for (const { h, layer } of mine) {
    if (layer === 'desk') { place(h, 1); continue; }
    if (!app) { if (changed) place(h, 0); continue; }
    let p = next(h, 3), n = 0; while (p && Number(p) && own.has(String(p)) && n++ < 50) p = next(p, 3);
    if (String(p) !== String(app)) place(h, app);
  }
};
exports.list = own => { // own: Set of our dancers' handles as strings
  const out = []; let h = top(0), guard = 0;
  while (h && Number(h) && guard++ < 2000) {
    const id = String(h), cur = h; h = next(cur, 2);
    if (own.has(id) || !visible(cur) || iconic(cur) || !titleLen(cur)) continue;
    const ex = Number(exStyle(cur, -20)); if (ex & 0x80 || ex & 0x20) continue;      // tool windows and click-through overlays
    const c = [0]; if (dwmInt(cur, 14, c, 4) === 0 && c[0]) continue;                  // hidden store apps, other virtual desktops
    const n = className(cur, name, 120); if (SKIP.has(name.toString('utf16le', 0, n * 2))) continue;
    const r = {}; if (dwmRect(cur, 9, r, 16) !== 0) continue;
    const w = r.right - r.left, hh = r.bottom - r.top; if (w < 60 || hh < 40) continue;
    out.push({ id, x: r.left, y: r.top, w, h: hh, max: !!zoomed(cur) });
  }
  return out;
};
