const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('cl', {
  do: async (op, args) => { const r = await ipcRenderer.invoke('do', op, args); if (r.error) throw new Error(r.error); return r.data; },
  on: (ch, f) => { if (['engine', 'desk', 'dancer', 'beat', 'mouse', 'bar'].includes(ch)) ipcRenderer.on(ch, (_, d) => f(d)); },
  pathOf: f => webUtils.getPathForFile(f), me: () => ipcRenderer.invoke('me'), game: (op, a) => ipcRenderer.invoke('game', op, a), tell: (ch, v) => { if (['solid', 'menu', 'wheel', 'drag', 'beat', 'pause', 'grip', 'button'].includes(ch)) ipcRenderer.send(ch, v); },
});
