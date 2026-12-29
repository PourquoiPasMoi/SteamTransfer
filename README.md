# Steam Transfer

A small Windows app for moving Steam games around without downloading them again. Back a game up
to an external drive, restore it on another PC, move it between Steam libraries, and download
torrents, all from one window.

Built with Rust and [Tauri 2](https://tauri.app). The installer is a few MB and does not need
admin rights.

## Sections

**Back up** (PC to drive). Pick one or more installed games and a drive. Each game is copied with
its Steam manifest and any save folders found, to `<drive>\Steam Transfer\<Game> (App <id>)`.
Games are queued and copied one at a time. A stopped or failed copy can be started again: finished
files are kept and only the rest is copied. Files are written under a temporary name and renamed
when complete, so a half-copied file never looks finished. When Steam updates a game, its cover
shows **Update**, and updating copies only the changed files.

**Restore** (drive to PC). Pick the drive and a Steam library. The game files and manifest go into
the library so Steam sees the game as installed. If the drive has no Steam library yet, the app
can create one and add it to Steam. Steam has to be closed while a restore runs.

**Move** (library to library). Move a game between Steam libraries on the same PC, including its
Workshop items and shader cache. The copy is checked before the old one is removed, and an
interrupted move can be resumed.

**Download** (magnet to PC). Paste a magnet link or open a `.torrent` file, choose where to save,
and follow speed, peers and time left. Downloads can be paused at any stage and continue after a
restart. A finished download shows as Done and stops uploading; turn on "Keep sharing after a
download finishes" in the speed and sharing settings to keep seeding. Upload and download speed
limits are in the same place. Covers are found
automatically from the download name, or you can pick your own.

Every copy is verified file by file (sizes, file count, total bytes). "Check every byte" compares a
backup with the installed game byte for byte.

## Website libraries

On the Download page you can add a website you are allowed to search and then look up titles on
it by name. The app requests the site's search page (`?s=<title>`), opens the first result on the
same site whose title contains your search, and takes the first magnet link and the artwork from
that page. The magnet is then added to your downloads.

When the page also lists links under an updates or patches heading (for example "Game
Updates"), they are kept with the result. Opening the game's card shows them by name under
"Game updates". A magnet link has a Download button and is added as its own download; any other
link is shown as text that opens in your browser, so you can download it by hand.

The app starts with no websites. It reads ordinary server-rendered HTML only; sites that build
their pages with JavaScript or need a sign-in are not supported. Results never follow a link to a
different website.

## Install

Download `Steam-Transfer_x.y.z_x64-setup.exe` from the [latest release](../../releases/latest)
and run it. On startup the app checks this repository's latest release and offers to install
newer versions (this can be turned off in the settings).

## Build from source

You need Rust (stable), Node 18 or newer, and the WebView2 runtime (already part of Windows 10
and 11).

```powershell
npm install
npm run dev          # run the app, reloading ui/ on change
cargo test --manifest-path src-tauri/Cargo.toml --lib
npm run build        # release build and installer in src-tauri/target/release/bundle/
```

To look at the interface with sample data in a normal browser, serve the `ui/` folder (for
example `python -m http.server --directory ui`). `ui/mock.js` stands in for the Rust side there.

```
ui/                   index.html, tokens.css (colours, sizes, motion), styles.css,
                      intro.js (opening animation), flow.js (transfer graph),
                      app.js (no framework, no build step), mock.js (browser preview)
src-tauri/src/
  steam.rs            find Steam, its libraries and installed games
  vdf.rs              reader for Valve's .acf / .vdf files
  engine.rs           copy, resume, mirror and verify (CopyFileExW, long paths)
  package.rs          backup folder format
  jobs.rs             transfer queue and the backup, restore, move and verify jobs
  torrent.rs          torrent downloads
  web_library.rs      website search
  covers.rs           cover art lookup
  settings.rs         saved settings
  sys.rs              Windows helpers and the update helper
  lib.rs              Tauri commands, events, cover-art protocol, updater
```

## Releases

Releases are built and published from a Windows PC:

```powershell
node scripts/release.mjs 1.0.1 "What changed in this version"
```

The script sets the version, runs the tests, builds and signs the installer, commits, tags,
pushes, and uploads the installer, its `.sig` file and `latest.json` to a GitHub release marked
as latest. Installed copies pick up the update the next time they start.

Signing needs the updater key at `%USERPROFILE%\.tauri\steam-transfer.key` and `gh` signed in to
the account that owns the repository. The key is never committed. If it is lost, installed copies
cannot verify new updates.
