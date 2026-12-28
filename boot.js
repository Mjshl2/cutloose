// The first thing that runs. If a newer Cutloose was downloaded last time, put it in place, then start.
const { app } = require('electron'), path = require('path');
if (process.env.CUTLOOSE_DATA) app.setPath('userData', process.env.CUTLOOSE_DATA);
if (process.env.CUTLOOSE_TEST || app.requestSingleInstanceLock()) {
  if (app.isPackaged) try { require('./swap.js').start(app.getPath('userData'), process.resourcesPath); } catch {}
  try { require('./main.js'); } catch (e) { // a new version that can't even begin: put the last one back and start that
    if (!app.isPackaged || !require('./swap.js').undo(app.getPath('userData'), process.resourcesPath)) throw e;
    app.relaunch(); app.exit(0);
  }
} else app.quit(); // already running: the other one opens its window
