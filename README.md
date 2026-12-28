# Cutloose

Cut anything out of a video or photo and let it loose on your Windows desktop, or play against it in three games.

Installed copies of Cutloose read `update.json` here, download only the files that changed, and put them in the next time they start.

## Putting out a new version

1. Raise `version` in `package.json`.
2. `node tools/publish.js <this repo's folder> "What changed" "Something else"`
3. `git push`

If the models, ffmpeg, Electron or anything in `node_modules` changed, raise `base` in `package.json` too. Those are too big to keep here, so Cutloose then sends people to the Releases page for the installer.

Licenses of everything used are in `NOTICES.txt`.
