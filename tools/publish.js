// node tools/publish.js <repo folder> [note] [note]…   Copies Cutloose into the repo, commits it, then commits update.json that points at that commit.
// Push afterwards. Every Cutloose out there fetches only the files whose fingerprint differs from its own.
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process'), { place, sha, newer } = require('../swap.js');
const [repo, ...notes] = process.argv.slice(2), src = path.join(__dirname, '..'), pkg = require('../package.json'), git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
const SHIP = ['main.js', 'boot.js', 'swap.js', 'update.js', 'engine.js', 'walk.js', 'winlist.js', 'preload.js', 'package.json', 'NOTICES.txt', 'ui', 'heic', 'examples'], MORE = ['package-lock.json', 'installer.nsi', 'icon.ico', 'tools', 'README.md'];
const old = path.join(repo, 'update.json'), was = fs.existsSync(old) && JSON.parse(fs.readFileSync(old)).version; if (was && !newer(pkg.version, was)) throw new Error(`${pkg.version} is not newer than ${was}. Raise the version in package.json first.`);
for (const p of [...SHIP, ...MORE]) { fs.rmSync(path.join(repo, p), { recursive: true, force: true }); fs.cpSync(path.join(src, p), path.join(repo, p), { recursive: true }); }
fs.writeFileSync(path.join(repo, '.gitattributes'), '* -text\n'); // Windows line endings would change the fingerprints
const files = {}, walk = p => { const f = path.join(repo, p); if (fs.statSync(f).isDirectory()) return fs.readdirSync(f).sort().forEach(n => walk(p + '/' + n)); if (/\.(md|map)$/.test(p)) return; if (!place('/x', p)) throw new Error('This file name can’t be updated: ' + p); files[p] = [sha(f), fs.statSync(f).size]; }; SHIP.forEach(walk);
git('add', '-A'); git('commit', '-q', '-m', 'Cutloose ' + pkg.version);
fs.writeFileSync(old, JSON.stringify({ version: pkg.version, base: pkg.base, ref: git('rev-parse', 'HEAD'), notes, files }, null, 1) + '\n'); git('add', 'update.json'); git('commit', '-q', '-m', `Offer ${pkg.version} to everyone`);
console.log(pkg.version, Object.keys(files).length, 'files', (Object.values(files).reduce((n, f) => n + f[1], 0) / 1e6).toFixed(1), 'MB');
