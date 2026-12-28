// the little bar of buttons that floats next to a cutout, never on top of it. Shared by the bar and the mouse watcher
const BAR = ['pause', 'edit', 'sound', 'trash'], CELL = 42;
const barButton = (x, y) => y < 0 || y >= CELL || x < 0 || x >= CELL * BAR.length ? null : BAR[Math.floor(x / CELL)];
if (typeof module !== 'undefined') module.exports = { BAR, CELL, barButton };
