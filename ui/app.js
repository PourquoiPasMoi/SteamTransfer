'use strict';
/* Game Library - UI. Vanilla JS, no build step.
   Talks to the Rust side through window.__TAURI__ (or ui/mock.js when opened in a normal browser). */

const $ = (sel, root = document) => root.querySelector(sel);

/** Tiny DOM builder: h('div', {class: 'x', onclick}, child, 'text'). Text is always set safely. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const fmtBytes = (n) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return i === 0 ? `${n} B` : `${n.toFixed(n >= 100 ? 0 : 1)} ${u[i]}`;
};
const fmtEta = (s) => {
  if (s == null || !isFinite(s)) return '';
  s = Math.round(s);
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
};
const num = (n) => Number(n || 0).toLocaleString();
const cdn = (id, file) => `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${id}/${file}`;
const buildNum = (b) => (b && /^\d+$/.test(b) ? Number(b) : null);

// ------------------------------------------------------------------------------------------ state

const S = {
  api: null,
  mode: 'backup',
  version: '',
  settings: {},
  games: [],
  binder: null,          // backup destination scan
  pkgByApp: {},
  restore: { binder: null, library: null, installed: {}, libraries: [], binders: [], loaded: false },
  move: { from: null, to: null, installed: {}, libraries: [], loaded: false },
  dl: { list: [], dir: null, link: '', signature: '', libraries: [], libraryId: null, siteQuery: '', searching: false },
  steamRunning: false,
  queue: { current: null, pending: [] },
  progress: null,
  lastResult: null,
  filter: 'all',
  search: '',
  update: null,
  updating: null,        // { version, done, total, phase: 'download' | 'install' } while self-updating
  loading: true,
};

// ------------------------------------------------------------------------------------------ api

function tauriApi() {
  const T = window.__TAURI__;
  return {
    invoke: T.core.invoke,
    listen: T.event.listen,
    win: T.window.getCurrentWindow(),
  };
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = reject;
    document.head.append(s);
  });
}

const call = (cmd, args) => S.api.invoke(cmd, args);

// ------------------------------------------------------------------------------------------ items

function jobState(match) {
  const cur = S.queue.current;
  if (cur && match(cur.spec)) return { busy: true, kind: cur.spec.kind, id: cur.id };
  const idx = S.queue.pending.findIndex((j) => match(j.spec));
  if (idx >= 0) return { queued: idx + 1, id: S.queue.pending[idx].id };
  return null;
}

function backupItems() {
  return S.games.map((g) => {
    const pkg = S.pkgByApp[g.app_id] || null;
    const job = jobState((s) => (s.kind === 'backup' || s.kind === 'verify') && s.app_id === g.app_id);
    let state;
    if (job?.busy) state = 'busy';
    else if (job?.queued) state = 'queued';
    else if (!pkg) state = 'new';
    else if (pkg.status !== 'complete') state = 'resume';
    else if (g.build_id && pkg.build_id && g.build_id !== pkg.build_id) state = 'update';
    else state = 'done';
    return { key: `b-${g.app_id}`, app_id: g.app_id, name: g.name, size: g.size_on_disk, art: g.art_url, state, job, game: g, pkg };
  });
}

function restoreItems() {
  const packages = S.restore.binder?.packages || [];
  return packages.map((p) => {
    const inst = S.restore.installed[p.app_id];
    const job = jobState((s) => s.kind === 'restore' && s.package === p.path);
    let state;
    if (job?.busy) state = 'busy';
    else if (job?.queued) state = 'queued';
    else if (p.status !== 'complete') state = 'broken';
    else if (inst?.partial) state = 'resume';
    else if (!inst) state = 'new';
    else {
      const a = buildNum(p.build_id), b = buildNum(inst.build_id);
      if (a != null && b != null && a !== b) state = a > b ? 'update' : 'newer';
      else state = 'done';
    }
    return { key: `r-${p.app_id}`, app_id: p.app_id, name: p.name, size: p.bytes, art: p.art_url, state, job, pkg: p, inst };
  });
}

function moveItems() {
  const m = S.move;
  if (!m.from) return [];
  return S.games.filter((g) => samePath(g.library_root, m.from)).map((g) => {
    const job = jobState((s) => s.kind === 'move' && s.app_id === g.app_id);
    let state;
    if (job?.busy) state = 'busy';
    else if (job?.queued) state = 'queued';
    else if (m.installed[g.app_id]?.moving) state = 'resume';
    else state = 'new';
    return { key: `m-${g.app_id}`, app_id: g.app_id, name: g.name, size: g.size_on_disk, art: g.art_url, state, job, game: g };
  });
}

const TORRENT_ACTIVE = ['fetching', 'checking', 'downloading'];

function activeWebLibrary() {
  return S.dl.libraries.find((library) => library.id === S.dl.libraryId) || null;
}

/** Cover candidates for a download: the website's artwork for the same magnet first, then its own cover. */
function torrentArtworkSources(torrent) {
  const hash = canonicalInfoHash(torrent.info_hash);
  const sources = [];
  if (hash) {
    for (const web of S.dl.libraries.flatMap((library) => library.items || [])) {
      if (web.image && magnetInfoHash(web.url) === hash) sources.push(web.image);
    }
  }
  if (torrent.cover) sources.push(torrent.cover);
  return [...new Set(sources)];
}

function downloadItems() {
  const torrentHashes = new Set(S.dl.list.map((t) => canonicalInfoHash(t.info_hash)).filter(Boolean));
  const torrents = S.dl.list.map((t) => ({
    key: `d-${t.key}`, app_id: null, name: t.name, size: t.total_bytes, art: torrentArtworkSources(t)[0] || null, state: t.state, torrent: t,
  }));
  // a magnet that is already a transfer shows as the transfer, not twice
  const website = (activeWebLibrary()?.items || [])
    .filter((web) => !torrentHashes.has(magnetInfoHash(web.url)))
    .map((web) => ({ key: `w-${web.url}`, app_id: null, name: web.name, size: web.total || 0, art: web.image, state: web.state || 'available', web }));
  return [...torrents, ...website];
}

const FILTERS = {
  backup: [
    ['all', 'All', () => true],
    ['new', 'Not backed up', (i) => i.state === 'new'],
    ['done', 'Backed up', (i) => i.state === 'done'],
    ['attention', 'Needs update', (i) => i.state === 'update' || i.state === 'resume'],
  ],
  download: [
    ['all', 'All', () => true],
    ['active', 'Downloading', (i) => (i.web ? i.state === 'downloading' : TORRENT_ACTIVE.includes(i.state) || i.state === 'paused')],
    ['done', 'Done', (i) => i.state === 'seeding' || i.state === 'done'],
  ],
  move: [
    ['all', 'All', () => true],
    ['attention', 'Unfinished', (i) => i.state === 'resume'],
  ],
  restore: [
    ['all', 'All', () => true],
    ['new', 'Not installed', (i) => i.state === 'new'],
    ['done', 'Installed', (i) => i.state === 'done' || i.state === 'newer'],
    ['attention', 'Needs update', (i) => i.state === 'update' || i.state === 'resume'],
  ],
};

function allItems() {
  return { backup: backupItems, restore: restoreItems, move: moveItems, download: downloadItems }[S.mode]();
}

function visibleItems() {
  const filter = FILTERS[S.mode].find((f) => f[0] === S.filter) || FILTERS[S.mode][0];
  const q = S.search.trim().toLowerCase();
  return allItems().filter((i) => filter[2](i) && (!q || i.name.toLowerCase().includes(q)));
}

const STICKERS = {
  backup: { done: ['Backed up', 'done'], update: ['Update', 'update'], resume: ['Unfinished', 'resume'] },
  move: { resume: ['Unfinished', 'resume'] },
  download: {
    fetching: ['Fetching info', 'queued'], checking: ['Checking', 'resume'], downloading: ['Downloading', 'busy'],
    paused: ['Paused', 'muted'], seeding: ['Done', 'done'], done: ['Done', 'done'], error: ['Error', 'error'],
  },
  restore: { done: ['Installed', 'done'], update: ['Update', 'update'], resume: ['Unfinished', 'resume'], newer: ['PC is newer', 'muted'], broken: ['Incomplete', 'muted'] },
};
const ACTIONS = {
  backup: { new: 'Back up', resume: 'Resume', update: 'Update', done: 'Details' },
  move: { new: 'Move', resume: 'Resume' },
  download: { fetching: 'Pause', checking: 'Pause', downloading: 'Pause', paused: 'Resume', seeding: 'Open', done: 'Open', error: 'Remove' },
  restore: { new: 'Restore', resume: 'Resume', update: 'Update', done: 'Details', newer: 'Details', broken: 'Unfinished' },
};

const WEB_STICKERS = { downloading: ['Downloading', 'busy'], added: ['Added', 'done'], done: ['Done', 'done'], error: ['Error', 'error'] };

function stickerFor(item) {
  if (item.web) return WEB_STICKERS[item.state] || null;
  if (item.torrent) return STICKERS.download[item.state] || null;
  if (item.state === 'busy') {
    const verb = { verify: 'Checking', restore: 'Restoring', move: 'Moving' }[item.job.kind] || 'Copying';
    return [verb, 'busy'];
  }
  if (item.state === 'queued') return [`Queued #${item.job.queued}`, 'queued'];
  return STICKERS[S.mode][item.state] || null;
}

// ------------------------------------------------------------------------------------------ icons & cover art

const SVG_NS = 'http://www.w3.org/2000/svg';
/** A line icon from the sprite in index.html. */
function icon(name, cls = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `ico ${cls}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const initials = (name) => name.replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const artSources = (item) => [item.art, cdn(item.app_id, 'library_600x900.jpg')].filter(Boolean);
const coverSources = (item) => (item.torrent
  ? torrentArtworkSources(item.torrent)
  : item.web ? [item.art].filter(Boolean)
  : [item.art, cdn(item.app_id, 'library_600x900.jpg'), cdn(item.app_id, 'header.jpg')].filter(Boolean));
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Newer Steam games keep their artwork under paths that can't be guessed; Steam's store is asked once per game. */
const storeArtCache = new Map();
function storeArt(appId) {
  if (!storeArtCache.has(appId)) storeArtCache.set(appId, call('steam_cover_urls', { appId: String(appId) }).then((urls) => (Array.isArray(urls) ? urls : []), () => []));
  return storeArtCache.get(appId);
}

function placeholderArt(cover, layers, item) {
  cover.classList.add('placeholder');
  for (const layer of layers) {
    layer.querySelector(':scope > img')?.remove();
    layer.append(h('div', { class: 'initials' }, initials(item.name) || icon('disc')));
  }
}

/** Put the artwork into each layer (one for a plain cover, two while a transfer reveals it). The first
 *  layer decides which source to try next when an image is missing; with none left the cover shows initials. */
function fillArt(cover, layers, item) {
  const sources = coverSources(item);
  if (!sources.length) return placeholderArt(cover, layers, item);
  let n = 0;
  const imgs = layers.map((layer, k) => {
    const img = h('img', { alt: '', draggable: 'false', decoding: 'async', loading: 'lazy', referrerpolicy: item.torrent || item.web ? 'no-referrer' : null, class: `loading${k === 0 ? ' base' : ''}` });
    img.onload = () => img.classList.remove('loading');
    layer.append(img);
    return img;
  });
  let asked = false;
  imgs[0].onerror = async () => {
    n++;
    if (n >= sources.length && !asked && item.app_id && !item.torrent && !item.web) {
      asked = true;
      const known = new Set(sources);
      sources.push(...(await storeArt(item.app_id)).filter((u) => !known.has(u)));
    }
    if (n < sources.length) imgs.forEach((i) => { i.src = sources[n]; });
    else placeholderArt(cover, layers, item);
  };
  imgs.forEach((i) => { i.src = sources[0]; });
}

// ------------------------------------------------------------------------------------------ render: shelf of covers

const NOUN = { backup: 'games', move: 'games', restore: 'backups', download: 'downloads' };
let nodeCache = new Map();   // item key -> { el, sig }, so a refresh only touches the cards that changed
let renderToken = 0;
const FIRST_CHUNK = 48;

const cardSig = (it) => [S.mode, it.state, it.name, it.size, it.torrent ? torrentArtworkSources(it.torrent).join(',') : it.art || '', it.web ? `${it.web.kind}${it.web.updates?.length || 0}` : '', it.job?.queued || '', it.job?.kind || ''].join('|');

/** Draw the covers. `animate` plays the entrance (mode, filter or search changed); a plain refresh
 *  keeps unchanged cards as they are, so nothing flickers while a transfer runs. */
function renderPages(animate) {
  const grid = $('#grid'), shelf = $('#binder');
  const token = ++renderToken;
  const items = visibleItems();
  if (animate) shelf.scrollTop = 0;
  shelf.classList.toggle('loading', S.loading);

  if (isLoadingView()) {
    nodeCache.clear();
    grid.replaceChildren(...Array.from({ length: 12 }, (_, i) => skeletonEl(i)));
    $('#pageCount').textContent = S.loading ? 'Reading your Steam libraries' : '';
    return;
  }
  const empty = emptyState(items);
  if (empty) {
    nodeCache.clear();
    grid.replaceChildren(empty);
    $('#pageCount').textContent = '';
    return;
  }

  const next = new Map();
  const els = items.map((it, i) => {
    const sig = cardSig(it);
    const old = nodeCache.get(it.key);
    let el;
    if (old && old.sig === sig) {
      el = old.el;
      el.style.setProperty('--i', i);
    } else {
      el = cardEl(it, i);
      if (animate && i < FIRST_CHUNK) {
        el.classList.add('enter');
        el.addEventListener('animationend', () => el.classList.remove('enter'), { once: true });
      }
    }
    next.set(it.key, { el, sig });
    return el;
  });
  nodeCache = next;
  grid.replaceChildren(...els.slice(0, FIRST_CHUNK));
  // big libraries: the rest follows in slices so the window never stalls
  let at = FIRST_CHUNK;
  const more = () => {
    if (token !== renderToken || at >= els.length) return;
    grid.append(...els.slice(at, at + FIRST_CHUNK));
    at += FIRST_CHUNK;
    requestAnimationFrame(more);
  };
  if (els.length > FIRST_CHUNK) requestAnimationFrame(more);
  $('#pageCount').textContent = `${items.length} ${NOUN[S.mode]}`;
}

function isLoadingView() {
  if (S.loading) return true;
  if (S.mode === 'restore') return !S.restore.loaded;
  if (S.mode === 'move') return !S.move.loaded;
  return false;
}

function skeletonEl(i) {
  return h('div', { class: 'card skeleton enter', style: `--i:${i}` },
    h('div', { class: 'cover' }), h('div', { class: 'strip' }, h('div', { class: 'bar' }), h('div', { class: 'bar' })));
}

function emptyState(items) {
  if (S.mode === 'backup') {
    if (!S.games.length) return note('No Steam games found', 'Game Library couldn\'t find any installed Steam games on this PC. If Steam is installed somewhere unusual, start Steam once and press Refresh.', [h('button', { class: 'btn primary', onclick: refreshAll }, icon('refresh', 'ico-spin'), 'Refresh')]);
  } else if (S.mode === 'download') {
    if (!downloadItems().length) {
      if (activeWebLibrary()) return note('Search this website', 'Type a title in the search box at the top and press Enter. The first match is added here with its magnet link and cover.', []);
      return note('Add a website', 'Add a website you are allowed to search, then find titles by name to get their magnet links and covers. You can also paste a magnet link in the search box or open a .torrent file. Progress, speed and peers show up here, and unfinished downloads carry on when you reopen the app.',
        [h('button', { class: 'btn primary', onclick: openWebsiteLibraryDialog }, icon('plus'), 'Add website')]);
    }
  } else if (S.mode === 'move') {
    if (S.move.libraries.length < 2) return note('You need a second Steam library', 'Moving works between Steam libraries on this PC. Pick the other drive and the app creates a Steam library there and adds it to Steam for you (Steam needs to be closed).', [h('button', { class: 'btn primary', onclick: () => newLibrary('move') }, icon('plus'), 'New Steam library'), h('button', { class: 'btn ghost', onclick: refreshMove }, icon('refresh', 'ico-spin'), 'Refresh')]);
    if (!items.length && !S.search && S.filter === 'all') return note('No games in this library', 'Pick another library in the From list.', []);
  } else {
    if (!S.restore.binder) return note('Where are your backups?', 'Plug in the drive that has your backups and pick it. The app looks for its "Steam Transfer" folder.', [h('button', { class: 'btn primary', onclick: chooseRestoreSource }, icon('folder'), 'Choose backup drive')]);
    if (!S.restore.binder.packages.length) return note('No backups here', `There are no backups in ${S.restore.binder.root}. Back up some games on the other PC first, or pick a different drive.`, [h('button', { class: 'btn primary', onclick: chooseRestoreSource }, icon('folder'), 'Choose another drive')]);
  }
  if (!items.length) {
    const dl = S.mode === 'download';
    const none = dl ? 'No downloads match' : 'No games match';
    const more = dl && S.search ? (activeWebLibrary() ? ` Press Enter to look for it on ${activeWebLibrary().title}.` : ' Press Enter to add a website and search it.') : '';
    return note('Nothing here', S.search ? `${none} "${S.search}".${more}` : 'Nothing matches this filter.', [h('button', { class: 'btn', onclick: () => { clearSmart(); S.filter = 'all'; renderAll(true); } }, 'Show everything')]);
  }
  return null;
}

function note(title, text, actions = []) {
  const art = h('div', { class: 'route-art', 'aria-hidden': 'true' },
    h('span', { class: 'ra-line' }), h('span', { class: 'ra-end a' }), h('span', { class: 'ra-end b' }), h('span', { class: 'ra-tile' }));
  return h('div', { class: 'page-empty' }, h('div', { class: 'note enter' }, art, h('h3', {}, title), h('p', {}, text), h('div', { class: 'actions' }, actions)));
}

function torrentPct(t) {
  return t.total_bytes ? Math.min(100, (t.progress_bytes / t.total_bytes) * 100) : 0;
}

function torrentMeta(t) {
  if (t.state === 'downloading') return `${torrentPct(t).toFixed(0)}% · ${fmtBytes(t.down_bps)}/s`;
  if (t.state === 'fetching') return 'Finding peers';
  if (t.state === 'checking') return `Checking ${torrentPct(t).toFixed(0)}%`;
  if (t.state === 'paused') return `${torrentPct(t).toFixed(0)}% · paused`;
  if (t.state === 'error') return 'Failed';
  return fmtBytes(t.total_bytes);
}

function webPct(web) {
  return web.total ? Math.min(100, ((web.downloaded || 0) / web.total) * 100) : 0;
}

/** On the cover while a file downloads: the share when the size is known, the bytes so far when it is not. */
function webCoverText(web) {
  return web.total ? `${webPct(web).toFixed(0)}%` : fmtBytes(web.downloaded || 0);
}

function webMeta(web) {
  const kind = web.kind || 'direct';
  if (web.state === 'downloading') return `${fmtBytes(web.downloaded)}${web.total ? ` / ${fmtBytes(web.total)}` : ''}`;
  if (web.state === 'added') return 'in transfers';
  if (web.state === 'done') return 'downloaded';
  if (web.state === 'error') return 'download failed';
  const updates = web.updates?.length ? ` · ${web.updates.length} ${web.updates.length === 1 ? 'update' : 'updates'}` : '';
  return (kind === 'magnet' ? 'magnet link' : kind === 'torrent' ? 'torrent file' : 'direct file') + updates;
}

function webActionLabel(web) {
  const kind = web.kind || 'direct';
  if (web.state === 'downloading') return `${webPct(web).toFixed(0)}%`;
  if (web.state === 'added') return 'In transfers';
  if (web.state === 'done') return 'Open folder';
  if (web.state === 'error') return 'Retry';
  return kind === 'magnet' ? 'Add magnet' : kind === 'torrent' ? 'Add torrent' : 'Download';
}

function webPrimary(web) {
  if (web.state === 'done') call('open_folder', { path: S.dl.dir }).catch(showError);
  else startWebDownload(web);
}

/** One game, backup or download: a cover with its state on it, the name and size below, and the action
 *  that rises over the cover on hover. While it transfers, the cover shows a slip: what has arrived in
 *  colour on one side of a diagonal cut, what has not yet dimmed on the other. */
function cardEl(item, i) {
  const t = item.torrent, w = item.web;
  const sticker = stickerFor(item);
  const reveal = t ? ['downloading', 'paused', 'checking'].includes(t.state) : w ? w.state === 'downloading' : item.state === 'busy';
  const pct = t ? torrentPct(t) : w ? webPct(w) : item.state === 'busy' && S.progress && S.progress.id === item.job.id ? progressPct(S.progress) : 0;

  const cover = h('div', { class: 'cover' });
  cover.style.setProperty('--p', pct);
  const layers = [cover];
  if (reveal) {
    cover.classList.add('reveal');
    if (t && t.state === 'paused') cover.classList.add('paused');
    const arrived = h('div', { class: 'arrived' });
    cover.append(arrived, h('div', { class: 'cut' }), h('div', { class: 'cover-pct' }, w ? webCoverText(w) : `${pct.toFixed(0)}%`));
    layers.push(arrived);
  }
  if (item.state === 'broken' || (t && t.state === 'error') || (w && w.state === 'error')) cover.classList.add('dim');
  if (item.state === 'queued') cover.classList.add('queued');
  fillArt(cover, layers, item);
  if (sticker) cover.append(h('div', { class: `sticker ${sticker[1]}` }, sticker[0]));

  const forward = !t && !w && ['new', 'resume', 'update'].includes(item.state);
  const label = t ? (ACTIONS.download[t.state] || 'Details')
    : w ? webActionLabel(w)
    : item.state === 'busy' ? `${pct.toFixed(0)}%` : item.state === 'queued' ? 'Queued' : ACTIONS[S.mode][item.state];
  const action = h('button', {
    class: `strip-action ${forward || (t && t.state === 'paused') ? '' : 'quiet'}`,
    disabled: w ? w.state === 'downloading' || w.state === 'added' : !t && (item.state === 'busy' || item.state === 'queued' || item.state === 'broken'),
    onclick: (e) => {
      e.stopPropagation();
      if (t) torrentPrimary(t);
      else if (w) webPrimary(w);
      else if (item.state === 'done' || item.state === 'newer') openCase(item, cover);
      else primaryAction(item);
    },
  }, label, forward ? icon('arrow') : null);
  cover.append(h('div', { class: 'hover-action' }, action));

  const open = () => (t ? openTorrentCase(t, cover) : w ? openWebCase(w, cover) : openCase(item, cover));
  return h('div', {
    class: `card ${(!t && !w && item.state === 'busy') || (w && w.state === 'downloading') ? 'busy' : ''} ${!t && !w && item.state === 'queued' ? 'pending' : ''}`,
    role: 'button', tabindex: '0', style: `--i:${i}`, dataset: { key: item.key }, title: item.name,
    onclick: open,
    onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); } },
  },
    cover,
    h('div', { class: 'strip' },
      h('div', { class: 'strip-title' }, item.name),
      h('div', { class: 'strip-meta' }, t ? h('span', { class: 'meta-text' }, torrentMeta(t)) : w ? h('span', { class: 'meta-text' }, webMeta(w)) : h('span', {}, fmtBytes(item.size)))));
}

// ------------------------------------------------------------------------------------------ render: chrome

function renderFilters() {
  const items = allItems();
  const bar = $('#filters');
  bar.replaceChildren(...FILTERS[S.mode].map(([key, label, fn]) => h('button', {
    class: `chip ${S.filter === key ? 'active' : ''}`,
    onclick: () => { S.filter = key; renderFilters(); renderPages(true); },
  }, label, h('span', { class: 'count' }, items.filter(fn).length))));
}

function driveEl(path, free, missing) {
  return h('div', { class: `drive ${missing ? 'missing' : ''}`, title: path },
    h('span', { class: 'drive-dot' }),
    h('span', { class: 'drive-path' }, path),
    free != null ? h('span', { class: 'drive-free' }, `${fmtBytes(free)} free`) : null,
  );
}

const btnIcon = (name, label, cls, onclick, title) => h('button', { class: `btn ${cls || ''}`, onclick, title }, icon(name, name === 'refresh' ? 'ico-spin' : ''), label);

function renderLocation(animate) {
  const loc = $('#location');
  loc.classList.toggle('enter', !!animate);
  loc.replaceChildren();
  if (S.mode === 'backup') {
    if (!S.binder) {
      appendAll(loc,
        h('div', { class: 'loc-group' }, h('span', { class: 'loc-label' }, 'Back up to'),
          btnIcon('folder', 'Choose a backup drive', 'primary', chooseDestination)),
        h('div', { class: 'loc-stats' }, h('span', {}, h('b', {}, S.games.length), ' games on this PC')),
      );
      return;
    }
    const items = backupItems();
    const count = (st) => items.filter((i) => i.state === st).length;
    appendAll(loc,
      h('div', { class: 'loc-group' }, h('span', { class: 'loc-label' }, 'Back up to'),
        driveEl(S.binder.root, S.binder.free_bytes, S.binder.free_bytes == null),
        h('button', { class: 'btn', onclick: chooseDestination }, 'Change'),
        h('button', { class: 'btn', onclick: () => call('open_folder', { path: S.binder.root }).catch(showError) }, 'Open'),
        btnIcon('refresh', 'Refresh', 'ghost', refreshAll, 'Rescan Steam and the drive')),
      h('div', { class: 'loc-stats' },
        h('span', {}, h('b', {}, count('done')), ` of ${items.length} backed up`),
        count('update') ? h('span', {}, h('b', {}, count('update')), ' need update') : null,
        count('resume') ? h('span', {}, h('b', {}, count('resume')), ' unfinished') : null),
    );
  } else if (S.mode === 'restore') {
    const r = S.restore;
    const sourceOptions = [...new Set([...(r.binder ? [r.binder.root] : []), ...r.binders.map((b) => b.path)])];
    const sourceSel = h('select', { class: 'select', onchange: (e) => e.target.value === '__browse' ? chooseRestoreSource() : loadRestoreSource(e.target.value) },
      ...sourceOptions.map((p) => h('option', { value: p, selected: r.binder && p === r.binder.root }, p)),
      h('option', { value: '__browse' }, 'Browse…'));
    const libOptions = uniquePaths([...(r.library ? [r.library] : []), ...r.libraries.map((l) => l.path)]);
    const libSel = h('select', {
      class: 'select',
      onchange: (e) => e.target.value === '__browse' ? chooseRestoreTarget() : e.target.value === '__new' ? newLibrary('restore') : setRestoreTarget(e.target.value),
    },
      ...libOptions.map((p) => h('option', { value: p, selected: samePath(p, r.library) }, libraryLabel(p, r.libraries))),
      h('option', { value: '__new' }, '+ New Steam library on another drive…'),
      h('option', { value: '__browse' }, 'Browse…'));
    const items = restoreItems();
    appendAll(loc,
      h('div', { class: 'loc-group' }, h('span', { class: 'loc-label' }, 'From'),
        sourceOptions.length ? sourceSel : btnIcon('folder', 'Choose backup drive', 'primary', chooseRestoreSource)),
      arrowEl(),
      h('div', { class: 'loc-group' }, h('span', { class: 'loc-label' }, 'Into'),
        libOptions.length ? libSel : btnIcon('library', 'Choose Steam library', '', chooseRestoreTarget),
        btnIcon('refresh', '', 'ghost', refreshRestore, 'Rescan')),
      S.steamRunning ? h('div', { class: 'warn' }, icon('warn'), 'Steam is running. Exit it (tray icon too) before restoring.') : null,
      h('div', { class: 'loc-stats' },
        h('span', {}, h('b', {}, items.length), ' backups'),
        h('span', {}, h('b', {}, items.filter((i) => i.state === 'done' || i.state === 'newer').length), ' installed')),
    );
  } else if (S.mode === 'download') {
    appendAll(loc,
      h('button', { class: 'save-summary', id: 'saveSummary', 'aria-haspopup': 'true', 'aria-expanded': 'false', title: 'Where downloads are saved, and the speed limit', onclick: (e) => openSaveMenu(e.currentTarget) },
        icon('folder'), h('span', { class: 'save-label' }, 'Saving to'), h('span', { class: 'save-path' }, S.dl.dir || '\u2026'),
        h('span', { class: 'save-limit' }, limitSummary()), icon('chevron', 'chev')),
      h('button', { class: 'btn ghost', onclick: openTorrentFile }, icon('plus'), 'Open .torrent file'),
    );
  } else {
    const m = S.move;
    const libs = m.libraries;
    if (libs.length < 2) {
      appendAll(loc,
        h('div', { class: 'loc-group' }, h('span', { class: 'loc-label' }, 'Move between'), h('span', { class: 'drive-free' }, `${libs.length} Steam library found`)),
        btnIcon('plus', 'New Steam library', '', () => newLibrary('move')),
        btnIcon('refresh', 'Refresh', 'ghost', refreshMove, 'Rescan'));
      return;
    }
    const countIn = (lib) => S.games.filter((g) => samePath(g.library_root, lib)).length;
    const fromSel = h('select', { class: 'select', onchange: (e) => setMoveFrom(e.target.value) },
      ...libs.map((l) => h('option', { value: l.path, selected: samePath(l.path, m.from) }, `${l.path}  (${countIn(l.path)} games)`)));
    const toSel = h('select', { class: 'select', onchange: (e) => e.target.value === '__new' ? newLibrary('move') : setMoveTo(e.target.value) },
      ...libs.filter((l) => !samePath(l.path, m.from)).map((l) => h('option', { value: l.path, selected: samePath(l.path, m.to) }, libraryLabel(l.path, libs))),
      h('option', { value: '__new' }, '+ New Steam library on another drive…'));
    const items = moveItems();
    appendAll(loc,
      h('div', { class: 'loc-group' }, h('span', { class: 'loc-label' }, 'From'), fromSel),
      arrowEl(),
      h('div', { class: 'loc-group' }, h('span', { class: 'loc-label' }, 'Into'), toSel,
        btnIcon('refresh', '', 'ghost', refreshMove, 'Rescan')),
      S.steamRunning ? h('div', { class: 'warn' }, icon('warn'), 'Steam is running. Exit it (tray icon too) before moving.') : null,
      h('div', { class: 'loc-stats' }, h('span', {}, h('b', {}, items.length), ' games in this library')),
    );
  }
}

/** append() turns null into the text "null", so drop empty slots first. */
function appendAll(parent, ...children) {
  parent.append(...children.filter((c) => c != null && c !== false));
}

function arrowEl() {
  const span = h('span', { class: 'arrow', 'aria-hidden': 'true' });
  span.innerHTML = '<svg viewBox="0 0 26 12"><path d="M1 6h22M18 1.5 23 6l-5 4.5"/></svg>';
  return span;
}

const samePath = (a, b) => !!a && !!b && a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
function uniquePaths(paths) {
  const out = [];
  for (const p of paths) if (p && !out.some((q) => samePath(p, q))) out.push(p);
  return out;
}

function progressPct(p) {
  return p && p.bytes_total ? Math.min(100, (p.bytes_done / p.bytes_total) * 100) : 0;
}

// ---- the dock: where a transfer travels

const KIND_VERB = { backup: 'Backing up', restore: 'Restoring', verify: 'Checking', move: 'Moving' };
const parentDir = (p) => p.replace(/[\\/][^\\/]*[\\/]?$/, '');
const setText = (el, v) => { if (el.textContent !== v) el.textContent = v; };

/** [from, to] ends of the route for a kind of job. `spec` is the job's own description when we have it. */
function routeFor(kind, spec) {
  const pc = { label: 'This PC', icon: 'pc' };
  const dir = (p, ico = 'folder') => (p ? { label: p, icon: ico } : { label: 'Not chosen', icon: ico });
  if (kind === 'backup') return [pc, dir(spec?.binder || S.binder?.root)];
  if (kind === 'verify') return [dir(spec?.binder || S.binder?.root), pc];
  if (kind === 'restore') return [dir(spec?.package ? parentDir(spec.package) : S.restore.binder?.root), dir(spec?.library || S.restore.library, 'library')];
  if (kind === 'move') {
    const g = spec ? S.games.find((x) => x.app_id === spec.app_id) : null;
    return [dir(g ? g.library_root : S.move.from, 'library'), dir(spec?.library || S.move.to, 'library')];
  }
  return [{ label: 'Peers', icon: 'globe' }, dir(spec?.folder || S.dl.dir || S.settings.download_dir)];
}

function setTitle(verb, name) {
  const el = $('#lcdTitle');
  const key = `${verb}\n${name}`;
  if (el.dataset.k === key) return;
  el.dataset.k = key;
  el.replaceChildren(...(verb ? [h('span', { class: 'verb' }, verb), name] : [name]));
}

/** Paint the dock. state: idle | run | done | error | update. p is 0 to 100 and drives the trail and the tile. */
function dockView(v) {
  const deck = $('#deck');
  const prev = deck.dataset.state;
  deck.dataset.state = v.state;
  // a different job starts from nothing: jump there instead of sliding back from the last one's 100%
  const key = v.key || '';
  if (deck.dataset.job !== key) {
    deck.dataset.job = key;
    deck.classList.add('snap');
    deck.style.setProperty('--p', v.p);
    void deck.offsetWidth;
    requestAnimationFrame(() => deck.classList.remove('snap'));
  } else {
    deck.style.setProperty('--p', v.p);
  }
  setTitle(v.verb || '', v.name);
  setText($('#lcdPct'), v.pctText || '');
  const [from, to] = v.route;
  for (const [id, end] of [['From', from], ['To', to]]) {
    const span = $(`#route${id}`);
    setText(span, end.label);
    span.parentElement.title = end.label;
    const use = $(`#route${id}Ico`);
    if (use.getAttribute('href') !== `#i-${end.icon}`) use.setAttribute('href', `#i-${end.icon}`);
  }
  const tile = $('#trayDisc');
  const bg = v.art && v.art.length ? v.art.map((s) => `url("${s}")`).join(', ') : '';
  if (tile.dataset.bg !== bg) { tile.dataset.bg = bg; tile.style.backgroundImage = bg; }
  tile.classList.toggle('cdr', !bg && (v.state === 'run' || v.state === 'done' || v.state === 'error'));
  setText($('#lcdStats'), v.stats || '');
  setText($('#lcdEta'), v.eta || '');
  setText($('#lcdFile'), v.file || '');
  renderFlow(v);
  if (v.state === 'done' && prev !== 'done') {
    // it has arrived: the tile settles into the slot and the destination answers
    const node = $('#nodeTo');
    for (const [el, cls] of [[tile, 'locked'], [node, 'arrived']]) {
      el.classList.remove(cls);
      void el.offsetWidth;
      el.classList.add(cls);
      el.addEventListener('animationend', () => el.classList.remove(cls), { once: true });
    }
  }
}

function renderDeck() {
  if (S.updating) return renderUpdateDeck();
  const cur = S.queue.current;
  const p = S.progress && cur && S.progress.id === cur.id ? S.progress : null;
  $('#stopBtn').disabled = !cur;
  if (cur) {
    const pct = progressPct(p);
    const v = { key: `job-${cur.id}`, flow: { key: `job-${cur.id}`, legend: 'copy' }, state: 'run', verb: KIND_VERB[cur.spec.kind], name: cur.title, p: pct, route: routeFor(cur.spec.kind, cur.spec), art: artSources({ app_id: cur.app_id, art: artFor(cur.app_id) }) };
    if (p) {
      const speed = p.speed > 0 ? ` · ${fmtBytes(p.speed)}/s` : '';
      Object.assign(v, {
        pctText: `${pct.toFixed(1)}%`,
        stats: `${p.stage ? `${p.stage} · ` : ''}${num(p.files_done)} / ${num(p.files_total)} files · ${fmtBytes(p.bytes_done)} / ${fmtBytes(p.bytes_total)}${speed}`,
        eta: p.eta_secs != null && p.eta_secs > 0 ? `${fmtEta(p.eta_secs)} left` : '',
        file: p.file || '',
      });
    } else {
      v.stats = 'Reading the file list';
    }
    dockView(v);
    return renderQueueList();
  }

  const last = S.lastResult;
  const activeWeb = S.dl.libraries.flatMap((library) => library.items).find((item) => item.state === 'downloading');
  if (activeWeb && !(last && Date.now() - last.at < 8000)) {
    const route = routeFor('download', { folder: S.dl.dir });
    route[0] = { label: 'Website', icon: 'globe' };
    dockView({
      key: `web-${activeWeb.url}`, flow: { key: `web-${activeWeb.url}`, legend: 'copy' }, state: 'run', verb: 'Downloading', name: activeWeb.name,
      p: webPct(activeWeb), pctText: activeWeb.total ? `${webPct(activeWeb).toFixed(1)}%` : '', route,
      art: activeWeb.image ? [activeWeb.image] : [],
      stats: `${fmtBytes(activeWeb.downloaded)}${activeWeb.total ? ` / ${fmtBytes(activeWeb.total)}` : ''}`,
      file: activeWeb.url,
    });
    return renderQueueList();
  }
  const activeTorrents = S.dl.list.filter((t) => t.state === 'downloading');
  if (activeTorrents.length && !(last && Date.now() - last.at < 8000)) {
    const top = activeTorrents.slice().sort((a, b) => b.down_bps - a.down_bps)[0];
    const down = activeTorrents.reduce((a, t) => a + t.down_bps, 0);
    const up = S.dl.list.reduce((a, t) => a + t.up_bps, 0);
    dockView({
      key: 'torrents', flow: { key: 'torrents', mirror: true, legend: 'torrent' }, state: 'run', verb: 'Downloading', name: activeTorrents.length > 1 ? `${activeTorrents.length} torrents` : top.name,
      p: torrentPct(top), pctText: `${torrentPct(top).toFixed(1)}%`, route: routeFor('download', { folder: top.folder }),
      art: torrentArtworkSources(top),
      stats: `Down ${fmtBytes(down)}/s · Up ${fmtBytes(up)}/s · ${top.peers} peers · ${fmtBytes(top.progress_bytes)} / ${fmtBytes(top.total_bytes)}`,
      eta: top.eta_secs ? `${fmtEta(top.eta_secs)} left` : '',
      file: activeTorrents.length > 1 ? top.name : '',
    });
    return renderQueueList();
  }
  if (last && Date.now() - last.at < 60000) {
    const ok = last.outcome === 'success';
    dockView({
      key: `job-${last.id}`, flow: { key: `job-${last.id}`, legend: 'copy' }, state: ok ? 'done' : last.outcome === 'cancelled' ? 'idle' : 'error',
      verb: ok ? 'Done' : last.outcome === 'cancelled' ? 'Stopped' : 'Error', name: last.title,
      p: ok ? 100 : 0, pctText: ok ? '100%' : '', route: routeFor(last.kind), art: artSources({ app_id: last.app_id, art: artFor(last.app_id) }),
      stats: last.message,
    });
  } else {
    const route = { backup: routeFor('backup'), restore: routeFor('restore'), move: routeFor('move'), download: routeFor('download') }[S.mode];
    dockView({
      state: 'idle', name: 'Ready', p: 0, route,
      stats: { backup: 'Pick a game to back it up', restore: 'Pick a backup to restore it', move: 'Pick a game to move it', download: 'Add a website or paste a magnet link' }[S.mode],
    });
  }
  renderQueueList();
}

function renderQueueList() {
  const list = $('#queueList');
  list.replaceChildren();
  if (!S.queue.pending.length) list.append(h('span', { class: 'queue-empty' }, 'nothing queued'));
  S.queue.pending.forEach((j, idx) => {
    const bg = artSources({ app_id: j.app_id, art: artFor(j.app_id) }).map((s) => `url("${s}")`).join(', ');
    list.append(h('div', { class: 'q-wrap', title: `${j.title} (${j.spec.kind})` },
      h('span', { class: 'q-num' }, idx + 1),
      h('div', { class: 'q-item', style: `background-image:${bg}` }),
      h('button', { class: 'q-x', 'aria-label': 'Remove from queue', title: 'Remove from queue', onclick: () => call('cancel_job', { id: j.id }) }, '×')));
  });
}

function artFor(appId) {
  return S.games.find((g) => g.app_id === appId)?.art_url
    || S.restore.binder?.packages.find((p) => p.app_id === appId)?.art_url
    || null;
}

function renderAll(animate) {
  const tabs = [...document.querySelectorAll('.tab')];
  tabs.forEach((t) => {
    const on = t.dataset.mode === S.mode;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on);
  });
  $('#nav').style.setProperty('--i', Math.max(0, tabs.findIndex((t) => t.dataset.mode === S.mode)));
  renderFilters();
  renderLocation(animate);
  renderSmartField();
  renderPages(animate);
  renderDeck();
}

/** Cheap progress update: touch only the busy card and the dock. */
function renderProgress() {
  renderDeck();
  const cur = S.queue.current;
  if (!cur) return;
  const pct = progressPct(S.progress);
  const key = ({ restore: 'r-', move: 'm-' }[cur.spec.kind] || 'b-') + cur.app_id;
  const card = document.querySelector(`.card[data-key="${CSS.escape(key)}"]`);
  const cover = card?.querySelector('.cover');
  if (cover) {
    cover.style.setProperty('--p', pct);
    const label = cover.querySelector('.cover-pct');
    if (label) setText(label, `${pct.toFixed(0)}%`);
  }
}

// ------------------------------------------------------------------------------------------ case (details modal)

function openCase(item, fromEl) {
  const isBackup = S.mode === 'backup';
  const facts = [];
  const add = (k, v, cls) => facts.push(h('dt', {}, k), h('dd', { class: cls || null }, v));
  let explain = '';
  const actions = [];
  const primary = primaryLabel(item);

  if (isBackup) {
    const g = item.game, p = item.pkg;
    add('Size on PC', fmtBytes(g.size_on_disk));
    add('Steam build on PC', g.build_id || 'unknown');
    add('Build on drive', p?.build_id || '—', item.state === 'update' ? 'warn-text' : item.state === 'done' ? 'good' : null);
    if (p?.completed_at) add('Last backup', p.completed_at);
    add('Game folder', g.game_path);
    if (p) add('Backup folder', p.path);
    if (!g.fully_installed) add('Steam says', 'An update is pending for this game', 'warn-text');
    explain = {
      new: 'Copies the game files, its Steam manifest and any save folders found onto the drive. The original stays where it is.',
      resume: 'This backup was interrupted. Resuming keeps every file that already finished and copies the rest.',
      update: 'Steam updated this game since the last backup. Updating copies only the files that changed and removes files the update deleted.',
      done: 'This backup matches the game on this PC. Use "Check every byte" if you want to be completely sure before wiping the PC.',
      busy: 'This game is being copied right now.',
      queued: 'Waiting for the current transfer to finish.',
    }[item.state];
    if (primary) actions.push(h('button', { class: 'btn primary', onclick: () => { closeModal(); primaryAction(item); } }, primary));
    if (p && p.status === 'complete' && item.state !== 'busy') actions.push(h('button', { class: 'btn', onclick: () => { closeModal(); enqueueVerify(item); } }, 'Check every byte'));
    if (item.state === 'busy') actions.push(h('button', { class: 'btn danger', onclick: () => { closeModal(); call('cancel_job', { id: item.job.id }); } }, 'Stop'));
    if (item.state === 'queued') actions.push(h('button', { class: 'btn', onclick: () => { closeModal(); call('cancel_job', { id: item.job.id }); } }, 'Remove from queue'));
    if (p) actions.push(h('button', { class: 'btn', onclick: () => call('open_folder', { path: p.path }).catch(showError) }, 'Open backup folder'));
    actions.push(h('button', { class: 'btn', onclick: () => call('open_folder', { path: g.game_path }).catch(showError) }, 'Open game folder'));
  } else if (S.mode === 'move') {
    const g = item.game;
    const target = S.move.libraries.find((l) => samePath(l.path, S.move.to));
    add('Size', fmtBytes(g.size_on_disk));
    add('Now in', g.library_root);
    add('Move to', S.move.to || 'choose a library');
    if (target) add('Free there', fmtBytes(target.free_bytes), target.free_bytes < g.size_on_disk ? 'warn-text' : 'good');
    if (!g.fully_installed) add('Steam says', 'An update is pending: let Steam finish it first', 'warn-text');
    explain = {
      new: 'Copies the game, its Workshop items and its shader cache to the other library and checks every file. Then it hands the game over to Steam there and removes the old copy. Steam must be closed. On the same drive it is an instant rename.',
      resume: 'A move was interrupted. The game still lives in its original library; resuming keeps the files already copied.',
      busy: 'Moving right now.',
      queued: 'Waiting for the current transfer to finish.',
    }[item.state];
    if (primary) actions.push(h('button', { class: 'btn primary', onclick: () => { closeModal(); primaryAction(item); } }, primary));
    if (item.state === 'busy') actions.push(h('button', { class: 'btn danger', onclick: () => { closeModal(); call('cancel_job', { id: item.job.id }); } }, 'Stop'));
    actions.push(h('button', { class: 'btn', onclick: () => call('open_folder', { path: g.game_path }).catch(showError) }, 'Open game folder'));
  } else {
    const p = item.pkg, inst = item.inst;
    add('Backup size', fmtBytes(p.bytes));
    add('Build on drive', p.build_id || 'unknown');
    add('Installed build', inst ? (inst.partial ? 'unfinished restore' : inst.build_id || 'unknown') : 'not installed', item.state === 'done' ? 'good' : item.state === 'update' ? 'warn-text' : null);
    if (p.completed_at) add('Backed up', p.completed_at);
    add('Restore into', S.restore.library || 'choose a Steam library');
    add('Backup folder', p.path);
    explain = {
      new: 'Copies the game into the Steam library and installs its manifest, so Steam sees it as installed. Steam must be closed while this runs.',
      resume: 'A previous restore was interrupted. Resuming keeps the finished files and copies the rest.',
      update: 'The drive has a newer build than this PC. Updating copies only the changed files, so you skip the Steam download.',
      done: 'This PC already has the same build as the drive.',
      newer: 'This PC already has a newer build than the drive. Restoring would make it older, so it is not offered.',
      broken: 'This backup never finished. Resume it on the PC it came from, then restore it here.',
      busy: 'Restoring right now.',
      queued: 'Waiting for the current transfer to finish.',
    }[item.state];
    if (primary) actions.push(h('button', { class: 'btn primary', onclick: () => { closeModal(); primaryAction(item); } }, primary));
    if (item.state === 'done') actions.push(h('button', { class: 'btn', onclick: () => { closeModal(); primaryAction(item, true); } }, 'Restore again (repair)'));
    if (item.state === 'busy') actions.push(h('button', { class: 'btn danger', onclick: () => { closeModal(); call('cancel_job', { id: item.job.id }); } }, 'Stop'));
    actions.push(h('button', { class: 'btn', onclick: () => call('open_folder', { path: p.path }).catch(showError) }, 'Open backup folder'));
  }

  const front = h('div', { class: 'case-front' });
  fillArt(front, [front], item);
  const origin = fromEl ? fromEl.getBoundingClientRect() : null;

  showModal(h('div', { class: `case ${origin ? 'flip' : ''}` },
    front,
    h('div', { class: 'liner' },
      h('h2', {}, item.name),
      h('div', { class: 'sub' }, `Steam app ${item.app_id}`),
      h('dl', { class: 'facts' }, facts),
      explain ? h('p', { class: 'explain' }, explain) : null,
      h('div', { class: 'actions' }, actions),
    )), true);
  flipFrom(front, origin);
}

/** The cover flies from its card into the details, so the dialog feels like the card opening. */
function flipFrom(front, rect) {
  if (!rect || reducedMotion()) return;
  const to = front.getBoundingClientRect();
  if (!to.width) return;
  front.animate([
    { transformOrigin: 'top left', transform: `translate(${rect.left - to.left}px, ${rect.top - to.top}px) scale(${rect.width / to.width}, ${rect.height / to.height})` },
    { transformOrigin: 'top left', transform: 'none' },
  ], { duration: 460, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
}

function primaryLabel(item) {
  if (S.mode === 'backup') {
    if (!S.binder && ['new', 'resume', 'update'].includes(item.state)) return 'Choose drive & back up';
    return { new: 'Back up', resume: 'Resume backup', update: 'Update backup' }[item.state] || null;
  }
  if (S.mode === 'move') return { new: S.move.to ? `Move to ${S.move.to}` : 'Move', resume: 'Resume move' }[item.state] || null;
  return { new: 'Restore to PC', resume: 'Resume restore', update: 'Update on PC' }[item.state] || null;
}

// ------------------------------------------------------------------------------------------ actions

async function primaryAction(item, force) {
  if (S.mode === 'move') return moveAction(item);
  if (S.mode === 'backup') {
    if (!S.binder) {
      const ok = await chooseDestination();
      if (!ok) return;
    }
    return enqueue({ kind: 'backup', app_id: item.app_id, binder: S.binder.root }, item.name, item.app_id);
  }
  if (!force && !['new', 'resume', 'update'].includes(item.state)) return openCase(item);
  if (!S.restore.library) {
    toast('Pick a Steam library', 'Choose which Steam library the game should go into.', '');
    return chooseRestoreTarget();
  }
  S.steamRunning = await call('steam_running').catch(() => false);
  if (S.steamRunning) {
    renderLocation();
    return dialog('Close Steam first', 'Steam is running. Exit it completely, including the icon in the system tray (right-click it and choose Exit Steam), then try again.\n\nThis stops Steam from overwriting the game\'s install record while it is being restored.', [['OK', 'primary']]);
  }
  return enqueue({ kind: 'restore', package: item.pkg.path, library: S.restore.library }, item.name, item.app_id);
}

async function moveAction(item) {
  const m = S.move;
  if (!['new', 'resume'].includes(item.state)) return openCase(item);
  if (!m.to) return toast('Pick a library', 'Choose which Steam library to move the game into.', '');
  S.steamRunning = await call('steam_running').catch(() => false);
  if (S.steamRunning) {
    renderLocation();
    return dialog('Close Steam first', 'Steam is running. Exit it completely, including the icon in the system tray (right-click it and choose Exit Steam), then try again.\n\nSteam has to be closed so it finds the game in its new library when it starts.', [['OK', 'primary']]);
  }
  if (!item.game.fully_installed) {
    return dialog('Let Steam finish first', `Steam has an update or download waiting for ${item.name}. Start Steam, let it finish, exit Steam, then move the game.`, [['OK', 'primary']]);
  }
  const target = m.libraries.find((l) => samePath(l.path, m.to));
  const sameDrive = item.game.library_root.slice(0, 2).toLowerCase() === m.to.slice(0, 2).toLowerCase();
  const choice = await dialog(`Move ${item.name}?`,
    `From:  ${item.game.library_root}\nTo:  ${m.to}${target ? `  (${fmtBytes(target.free_bytes)} free)` : ''}\n\n` +
    (sameDrive
      ? 'Both libraries are on the same drive, so this is instant.'
      : `About ${fmtBytes(item.size)} will be copied and checked. The old copy is deleted only after everything is verified.`) +
    '\n\nKeep Steam closed until it finishes.',
    [['Cancel', ''], ['Move', 'primary', 'move']]);
  if (choice !== 'move') return;
  return enqueue({ kind: 'move', app_id: item.app_id, library: m.to }, item.name, item.app_id);
}

function enqueueVerify(item) {
  return enqueue({ kind: 'verify', app_id: item.app_id, binder: S.binder.root }, item.name, item.app_id);
}

async function enqueue(spec, title, appId) {
  try {
    await call('enqueue', { spec, title, appId });
    if (S.queue.current) toast('Added to the queue', `${title} will start when the current transfer finishes.`, '');
  } catch (e) {
    showError(e);
  }
}

async function chooseDestination() {
  const picked = await call('pick_folder', { title: 'Choose the drive or folder to back up to', start: S.settings.destination || null }).catch(showError);
  if (!picked) return false;
  S.settings.destination = picked;
  await saveSettings();
  await loadBinder();
  renderAll();
  return true;
}

async function chooseRestoreSource() {
  const picked = await call('pick_folder', { title: 'Choose the drive that has your backups', start: S.settings.restore_source || null }).catch(showError);
  if (picked) await loadRestoreSource(picked);
  else renderLocation();
}

async function loadRestoreSource(path) {
  try {
    S.restore.binder = await call('scan_binder', { path });
    S.settings.restore_source = path;
    saveSettings();
  } catch (e) { showError(e); }
  renderAll(true);
}

async function chooseRestoreTarget() {
  const picked = await call('pick_folder', { title: 'Choose a Steam library (or the drive it is on)', start: S.restore.library || null }).catch(showError);
  if (!picked) { renderLocation(); return; }
  const lib = await call('detect_library', { path: picked });
  if (!lib) {
    const choice = await dialog('Create a Steam library there?', `There's no Steam library at ${picked} yet.\n\nGame Library can create one and add it to Steam for you, so restored games show up as installed. Steam needs to be closed for this.`, [['Cancel', ''], ['Create library', 'primary', 'create']]);
    if (choice === 'create') return createLibraryAt(picked, 'restore');
    renderLocation();
    return;
  }
  setRestoreTarget(lib);
}

function libraryLabel(path, libraries) {
  const info = libraries.find((l) => samePath(l.path, path));
  if (!info) return path;
  const free = info.free_bytes != null ? `  ·  ${fmtBytes(info.free_bytes)} free` : '';
  return `${path}${free}${info.registered === false ? '  ·  not in Steam yet (added on first use)' : ''}`;
}

/** Pick a drive or folder and create a Steam library there. */
async function newLibrary(forTab) {
  const picked = await call('pick_folder', { title: 'Pick the drive (or folder) for the new Steam library', start: null }).catch(showError);
  if (!picked) { renderLocation(); return; }
  return createLibraryAt(picked, forTab);
}

async function createLibraryAt(picked, forTab) {
  try {
    const created = await call('create_library', { path: picked });
    toast('Steam library ready', `${created.path}\n${created.note}`, 'ok');
    if (forTab === 'move') {
      S.move.to = created.path;
      S.settings.move_to = created.path;
      saveSettings();
      await refreshMove();
    } else {
      S.restore.libraries = await call('list_libraries').catch(() => S.restore.libraries);
      await setRestoreTarget(created.path);
    }
  } catch (e) {
    showError(e);
    renderLocation();
  }
}

async function setRestoreTarget(lib) {
  S.restore.library = lib;
  S.settings.restore_target = lib;
  saveSettings();
  await loadInstalled();
  renderAll();
}

async function saveSettings() {
  try { await call('save_settings', { settings: S.settings }); } catch (e) { console.warn(e); }
}

// ------------------------------------------------------------------------------------------ data loading

async function loadGames() {
  try { S.games = await call('scan_library'); } catch (e) { showError(e); S.games = []; }
}

async function loadBinder() {
  if (!S.settings.destination) { S.binder = null; S.pkgByApp = {}; return; }
  try {
    S.binder = await call('scan_binder', { path: S.settings.destination });
    S.pkgByApp = Object.fromEntries(S.binder.packages.map((p) => [p.app_id, p]));
  } catch (e) { showError(e); }
}

async function loadInstalled() {
  if (!S.restore.library) { S.restore.installed = {}; return; }
  try { S.restore.installed = await call('library_state', { library: S.restore.library }); } catch (e) { showError(e); }
}

async function refreshAll() {
  await Promise.all([loadGames(), loadBinder()]);
  renderAll();
}

async function refreshRestore(animate) {
  const r = S.restore;
  const [libs, binders] = await Promise.all([call('list_libraries').catch(() => []), call('find_binders').catch(() => [])]);
  r.libraries = libs;
  r.binders = binders;
  if (!r.library) r.library = S.settings.restore_target || libs[0]?.path || null;
  r.library = libs.find((l) => samePath(l.path, r.library))?.path || r.library;
  const source = r.binder?.root || S.settings.restore_source || binders[0]?.path || S.settings.destination;
  if (source) {
    try { r.binder = await call('scan_binder', { path: source }); } catch (e) { showError(e); }
  }
  await loadInstalled();
  S.steamRunning = await call('steam_running').catch(() => false);
  r.loaded = true;
  renderAll(animate === true);
}

// ---- torrents

async function startDownload() {
  const link = (S.dl.link || '').trim();
  if (!link) return toast('Paste a magnet link first', 'Copy a magnet link (it starts with magnet:?) and paste it into the box.', '');
  if (!S.dl.dir) return chooseDownloadDir();
  try {
    await call('torrent_add', { link, folder: S.dl.dir });
    clearSmart();
    S.filter = 'all';
    await pollTorrents(true);
  } catch (e) { showError(e); }
}

async function openTorrentFile() {
  const path = await call('pick_torrent_file').catch(showError);
  if (!path) return;
  if (!S.dl.dir) await chooseDownloadDir();
  if (!S.dl.dir) return;
  try {
    await call('torrent_add_file', { path, folder: S.dl.dir });
    await pollTorrents(true);
  } catch (e) { showError(e); }
}

async function chooseDownloadDir() {
  const picked = await call('pick_folder', { title: 'Where should downloads be saved?', start: S.dl.dir }).catch(showError);
  if (!picked) return;
  S.dl.dir = picked;
  S.settings.download_dir = picked;
  saveSettings();
  renderLocation();
}

async function torrentPrimary(t) {
  try {
    if (['downloading', 'checking', 'fetching'].includes(t.state)) await call('torrent_pause', { key: t.key });
    else if (t.state === 'paused') await call('torrent_resume', { key: t.key });
    else if (t.state === 'seeding' || t.state === 'done') await call('open_folder', { path: t.folder });
    else if (t.state === 'error') return removeTorrent(t);
    await pollTorrents(true);
  } catch (e) { showError(e); }
}

async function removeTorrent(t) {
  const hasFiles = t.id != null;
  const choice = await dialog(
    `Remove ${t.name}?`,
    hasFiles ? 'This deletes the transfer, its downloaded files, and its torrent folder from your disk.' : 'This removes the pending transfer.',
    [['Cancel', ''], [hasFiles ? 'Remove and delete files' : 'Remove', 'danger', 'remove']],
  );
  if (choice !== 'remove') return;
  try {
    await call('torrent_remove', { key: t.key, deleteFiles: hasFiles });
    await pollTorrents(true);
  } catch (e) { showError(e); }
}

// ---- website libraries: a site you may search, its magnet and file results, and how they join the transfers

function webTitleKey(name) {
  return String(name || '').normalize('NFKD').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function canonicalInfoHash(hash) {
  const value = String(hash || '').trim().toUpperCase();
  if (/^[0-9A-F]{40}$/.test(value)) return value.toLowerCase();
  if (!/^[A-Z2-7]{32}$/.test(value)) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let accumulator = 0, bits = 0, hex = '';
  for (const char of value) {
    accumulator = (accumulator << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      hex += ((accumulator >>> bits) & 0xff).toString(16).padStart(2, '0');
      accumulator &= bits ? (1 << bits) - 1 : 0;
    }
  }
  return bits === 0 && hex.length === 40 ? hex : null;
}

function magnetInfoHash(link) {
  try {
    const xt = new URL(link).searchParams.getAll('xt')
      .find((value) => value.toLowerCase().startsWith('urn:btih:'));
    return canonicalInfoHash(xt?.slice('urn:btih:'.length));
  } catch { return null; }
}

/** Keep imported magnet cards in sync with the real transfer list, including removals. */
function syncWebTransferStates(torrents = S.dl.list) {
  const activeHashes = new Set(torrents.map((torrent) => canonicalInfoHash(torrent.info_hash)).filter(Boolean));
  let changed = false;
  for (const library of S.dl.libraries) {
    for (const web of library.items || []) {
      if (web.kind !== 'magnet') continue;
      const hash = magnetInfoHash(web.url);
      if (!hash) continue;
      const next = activeHashes.has(hash) ? 'added' : web.state === 'added' ? 'available' : web.state;
      if (next !== web.state) {
        web.state = next;
        changed = true;
      }
    }
  }
  return changed;
}

function dedupeWebItems(items) {
  const unique = new Map();
  for (const item of (items || []).filter((entry) => entry.kind === 'magnet')) {
    const key = webTitleKey(item.name) || item.url;
    const existing = unique.get(key);
    if (!existing) unique.set(key, { ...item, updates: cleanUpdates(item.updates) });
    else {
      if (!existing.image && item.image) existing.image = item.image;
      // searching a title again picks up the updates the page lists now
      if (item.updates?.length) existing.updates = cleanUpdates(item.updates);
    }
  }
  return [...unique.values()];
}

function cleanUpdates(updates) {
  return (Array.isArray(updates) ? updates : [])
    .filter((update) => update && typeof update.url === 'string' && (isMagnet(update.url) || /^https?:\/\//i.test(update.url)))
    .map(({ name, url }) => ({ name: String(name || 'Update'), url, kind: isMagnet(url) ? 'magnet' : 'link' }));
}

/** The website result a download came from, so its details can still offer that game's updates. */
function webForTorrent(t) {
  const hash = canonicalInfoHash(t.info_hash);
  if (!hash) return null;
  return S.dl.libraries.flatMap((library) => library.items || []).find((web) => magnetInfoHash(web.url) === hash) || null;
}

function updateInTransfers(update) {
  const hash = magnetInfoHash(update.url);
  return !!hash && S.dl.list.some((t) => canonicalInfoHash(t.info_hash) === hash);
}

const updatesSig = (updates) => (updates || []).map((update) => (updateInTransfers(update) ? 1 : 0)).join('');

/** "Game updates" in a game's details: every update the page listed, by name. A magnet has its own
 *  download button; any other link is text that opens in the browser, to download by hand. */
function updatesSection(updates) {
  if (!updates?.length) return null;
  return h('section', { class: 'updates' },
    h('h3', {}, 'Game updates', h('span', { class: 'updates-count' }, updates.length)),
    h('ul', { class: 'update-list' }, updates.map((update) => {
      if (update.kind === 'link') {
        return h('li', { class: 'update-row' },
          h('button', { class: 'update-link', title: update.url, onclick: () => call('open_link', { url: update.url }).catch(showError) }, update.name),
          h('span', { class: 'update-host' }, linkHost(update.url)));
      }
      const added = updateInTransfers(update);
      const button = h('button', { class: 'btn', disabled: added, onclick: () => addUpdate(update, button) }, added ? 'In transfers' : 'Download');
      return h('li', { class: 'update-row' }, h('span', { class: 'update-name', title: update.name }, update.name), button);
    })));
}

function linkHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

async function addUpdate(update, button) {
  if (!S.dl.dir) await chooseDownloadDir();
  if (!S.dl.dir) return;
  button.disabled = true;
  try {
    await call('torrent_add', { link: update.url, folder: S.dl.dir });
    setText(button, 'In transfers');
    toast(`${update.name} added`, 'The update is now in your transfer list.', 'ok');
    await pollTorrents(true);
  } catch (e) { button.disabled = false; showError(e); }
}

/** Details of a website result: the game itself first, then its updates to pick from when the page lists any.
 *  Opening the details never starts a download; only the buttons do. */
function openWebCase(web, fromEl) {
  const library = S.dl.libraries.find((entry) => (entry.items || []).includes(web));
  const updates = web.updates || [];
  const count = updates.length;
  const hasLinks = updates.some((update) => update.kind === 'link');
  const explain = !count ? 'Nothing is downloaded until you add it. Adding puts the game in your transfers and starts the download.'
    : `This page lists ${count} ${count === 1 ? 'update' : 'updates'} for the game. Each one you download is added to your transfers on its own.${hasLinks ? ' Underlined names are web links: they open in your browser.' : ''}`;
  const front = h('div', { class: 'case-front' });
  fillArt(front, [front], { web, name: web.name, art: web.image });
  const origin = fromEl ? fromEl.getBoundingClientRect() : null;
  showModal(h('div', { class: `case ${origin ? 'flip' : ''}` }, front,
    h('div', { class: 'liner' },
      h('h2', {}, web.name),
      h('div', { class: 'sub' }, 'Website result'),
      h('dl', { class: 'facts' },
        h('dt', {}, 'Found on'), h('dd', {}, library?.title || 'Website'),
        h('dt', {}, 'Game'), h('dd', { class: web.state === 'added' ? 'good' : null }, web.state === 'added' ? 'In transfers' : 'Magnet link'),
        h('dt', {}, 'Saves to'), h('dd', {}, S.dl.dir || 'not chosen yet')),
      h('p', { class: 'explain' }, explain),
      updatesSection(updates),
      h('div', { class: 'actions' },
        h('button', { class: 'btn primary', disabled: web.state === 'added', onclick: () => { closeModal(); webPrimary(web); } }, webActionLabel(web))))), true);
  flipFrom(front, origin);
}

function loadWebLibraries() {
  try {
    const saved = JSON.parse(localStorage.getItem('steam-transfer.web-libraries') || '[]');
    if (!Array.isArray(saved)) return;
    S.dl.libraries = saved.map((library) => ({
      ...library,
      id: library.id || library.source_url,
      items: dedupeWebItems(library.items).map((item) => ({ ...item, state: 'available', downloaded: 0, total: null, path: null, error: null })),
    }));
    S.dl.libraryId = localStorage.getItem('steam-transfer.web-library') || S.dl.libraries[0]?.id || null;
    if (!S.dl.libraries.some((library) => library.id === S.dl.libraryId)) S.dl.libraryId = S.dl.libraries[0]?.id || null;
  } catch { S.dl.libraries = []; S.dl.libraryId = null; }
}

function saveWebLibraries() {
  const clean = S.dl.libraries.map((library) => ({
    id: library.id, source_url: library.source_url, title: library.title, image: library.image,
    items: library.items.map(({ name, url, image, kind, updates }) => ({ name, url, image, kind, updates: updates || [] })),
  }));
  localStorage.setItem('steam-transfer.web-libraries', JSON.stringify(clean));
  if (S.dl.libraryId) localStorage.setItem('steam-transfer.web-library', S.dl.libraryId);
  else localStorage.removeItem('steam-transfer.web-library');
}

function openWebsiteLibraryDialog() {
  const input = h('input', { class: 'web-url-input', type: 'url', placeholder: 'https://example.org/', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Website address' });
  const status = h('p', { class: 'web-import-status' }, 'Add the website once, then search it by title from the Download bar.');
  const add = h('button', { class: 'btn primary', type: 'submit' }, 'Add website');
  const form = h('form', {
    class: 'dialog web-import-dialog', novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      const url = input.value.trim();
      if (!url) return;
      input.disabled = true; add.disabled = true; status.classList.remove('error'); status.textContent = 'Checking the website';
      try {
        await addWebsiteSource(url);
        closeModal();
      } catch (error) {
        input.disabled = false; add.disabled = false; status.textContent = String(error);
        status.classList.add('error');
      }
    },
  },
    h('h2', {}, 'Add a website'),
    h('p', {}, 'Enter the main address of a website you are allowed to search. Adding it stores the source only; it does not import the whole catalog.'),
    input,
    status,
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Cancel'), add));
  showModal(form, true);
  setTimeout(() => input.focus(), 30);
}

async function addWebsiteSource(url, refreshing = false) {
  const source = await call('inspect_web_source', { url });
  const current = refreshing ? activeWebLibrary() : null;
  const entry = { ...source, id: source.source_url, items: current?.items || [] };
  const old = S.dl.libraries.findIndex((candidate) => candidate.id === entry.id || (refreshing && candidate.id === current?.id));
  if (old >= 0) S.dl.libraries.splice(old, 1, entry); else S.dl.libraries.push(entry);
  S.dl.libraryId = entry.id;
  saveWebLibraries();
  renderAll(true);
  toast(refreshing ? 'Website refreshed' : 'Website added', refreshing ? entry.title : `${entry.title} is ready to search.`, 'ok');
}

async function refreshWebsiteLibrary() {
  const library = activeWebLibrary();
  if (!library) return;
  try { await addWebsiteSource(library.source_url, true); } catch (e) { showError(e); }
}

async function searchWebsite() {
  const library = activeWebLibrary();
  const query = S.dl.siteQuery.trim();
  if (!library) return openWebsiteLibraryDialog();
  if (!query) return toast('Enter a title', 'Type the title you want to find on this website.', '');
  S.dl.searching = true;
  renderSmartField();
  try {
    const item = await call('search_web_source', { url: library.source_url, query });
    const before = library.items.length;
    library.items = dedupeWebItems([...library.items, { ...item, state: 'available', downloaded: 0, total: null, path: null, error: null }]);
    saveWebLibraries();
    clearSmart();
    renderAll(true);
    toast(before === library.items.length ? 'Already in this library' : 'Magnet found', item.name, 'ok');
  } catch (e) {
    showError(e);
  } finally {
    S.dl.searching = false;
    renderSmartField();
  }
}

async function removeWebsiteLibrary() {
  const library = activeWebLibrary();
  if (!library) return;
  const choice = await dialog(`Remove ${library.title}?`, 'This removes the imported catalog only. Files already downloaded are not touched.', [['Cancel', ''], ['Remove', 'danger', 'remove']]);
  if (choice !== 'remove') return;
  S.dl.libraries = S.dl.libraries.filter((entry) => entry.id !== library.id);
  S.dl.libraryId = S.dl.libraries[0]?.id || null;
  saveWebLibraries();
  renderAll(true);
}

async function startWebDownload(web) {
  if (web.state === 'downloading' || web.state === 'added') return;
  if (!S.dl.dir) await chooseDownloadDir();
  if (!S.dl.dir) return;
  if (web.kind === 'magnet' || web.kind === 'torrent') {
    try {
      await call('torrent_add', { link: web.url, folder: S.dl.dir });
      web.state = 'added';
      await pollTorrents(true);
      toast(`${web.name} added`, 'The torrent is now in your transfer list.', 'ok');
    } catch (e) { web.state = 'error'; web.error = String(e); showError(e); }
    renderAll();
    return;
  }
  web.state = 'downloading'; web.downloaded = 0; web.total = null; web.error = null;
  renderAll();
  try {
    web.path = await call('download_web_file', { url: web.url, folder: S.dl.dir, name: web.name });
    web.state = 'done';
    toast(`${web.name} downloaded`, `Saved to ${web.path}`, 'ok');
  } catch (e) {
    web.state = 'error'; web.error = String(e); showError(e);
  }
  renderAll();
}

const webMark = new Map();

/** Direct downloads report bytes, not speed: take the speed from the last two readings. */
function trackWebSpeed(web) {
  const key = `web-${web.url}`;
  if (web.state !== 'downloading') { webMark.delete(key); Flow.stop(key); return; }
  const now = performance.now(), mark = webMark.get(key);
  if (!mark) return void webMark.set(key, { at: now, bytes: web.downloaded });
  if (now - mark.at < 400) return;
  Flow.record(key, Math.max(0, (web.downloaded - mark.bytes) / ((now - mark.at) / 1000)));
  webMark.set(key, { at: now, bytes: web.downloaded });
}

/** Progress from a direct file download: touch the one card and the dock, rebuild only when the stage changes. */
function onWebProgress(progress) {
  const web = S.dl.libraries.flatMap((library) => library.items).find((item) => item.url === progress.url);
  if (!web) return;
  const stageChanged = web.state !== progress.state;
  web.state = progress.state;
  web.downloaded = progress.downloaded || 0;
  web.total = progress.total || null;
  if (progress.path) web.path = progress.path;
  trackWebSpeed(web);
  if (S.mode !== 'download') return;
  if (stageChanged) { renderFilters(); renderPages(); renderDeck(); return; }
  const card = document.querySelector(`.card[data-key="${CSS.escape(`w-${web.url}`)}"]`);
  if (card) {
    card.querySelector('.cover')?.style.setProperty('--p', webPct(web));
    const label = card.querySelector('.cover-pct');
    if (label) setText(label, webCoverText(web));
    const meta = card.querySelector('.meta-text');
    if (meta) setText(meta, webMeta(web));
  }
  renderDeck();
}


/** The rows of a download's details: [id, label, value, cssClass]. Which rows appear depends only on
 *  the download's stage, so the open details can refresh their values in place every second. */
function torrentFacts(t) {
  const rows = [];
  const add = (id, label, value, cls) => rows.push([id, label, value, cls || null]);
  add('status', 'Status', { fetching: 'Fetching torrent info from peers (you can pause this)', checking: 'Checking existing files', downloading: 'Downloading', paused: 'Paused', done: 'Downloaded', seeding: 'Downloaded (sharing with others while the app is open)', error: 'Error' }[t.state], t.state === 'seeding' || t.state === 'done' ? 'good' : t.state === 'error' ? 'warn-text' : null);
  if (t.error) add('error', 'Problem', t.error, 'warn-text');
  if (t.total_bytes) add('size', 'Size', fmtBytes(t.total_bytes));
  if (t.total_bytes) add('done', 'Downloaded', `${fmtBytes(t.progress_bytes)} (${torrentPct(t).toFixed(1)}%)`);
  if (t.state === 'downloading' || t.state === 'seeding') add('speed', 'Speed', `Down ${fmtBytes(t.down_bps)}/s   Up ${fmtBytes(t.up_bps)}/s`);
  if (t.state === 'downloading') add('eta', 'Time left', t.eta_secs ? fmtEta(t.eta_secs) : 'working it out…');
  if (t.id != null) add('peers', 'Peers', t.peers ? `${t.peers} connected (${t.seeders} seeders)` : 'looking for peers…');
  if (t.id != null) add('up', 'Uploaded', fmtBytes(t.uploaded_bytes));
  add('folder', 'Saved to', t.folder);
  return rows;
}

/** The download whose details are open, so polling can keep them current. */
let openTorrent = null;

function refreshOpenTorrent() {
  if (!openTorrent || !modalOpen()) return;
  const t = S.dl.list.find((x) => x.key === openTorrent.key);
  if (!t) return;
  const rows = torrentFacts(t);
  const layout = torrentLayout(t, rows);
  if (layout !== openTorrent.layout) return openTorrentCase(t);   // stage changed: rebuild
  if (t.total_bytes) setText(openTorrent.flowPct, `${torrentPct(t).toFixed(1)}%`);
  for (const [id, , value, cls] of rows) {
    const dd = openTorrent.cells.get(id);
    if (!dd) continue;
    if (dd.textContent !== value) dd.textContent = value;
    dd.className = cls || '';
  }
}

const torrentLayout = (t, rows) => `${t.state}|${torrentArtworkSources(t).join('|')}|${rows.map((r) => r[0]).join(',')}|${updatesSig(webForTorrent(t)?.updates)}`;

function openTorrentCase(t, fromEl) {
  const rows = torrentFacts(t);
  const cells = new Map();
  const facts = rows.flatMap(([id, label, value, cls]) => {
    const dd = h('dd', { class: cls }, value);
    cells.set(id, dd);
    return [h('dt', {}, label), dd];
  });
  const actions = [];
  if (['downloading', 'checking', 'fetching'].includes(t.state)) actions.push(h('button', { class: 'btn', onclick: () => { closeModal(); torrentPrimary(t); } }, 'Pause'));
  if (t.state === 'paused') actions.push(h('button', { class: 'btn primary', onclick: () => { closeModal(); torrentPrimary(t); } }, 'Resume'));
  if (t.state === 'seeding') actions.push(h('button', { class: 'btn', onclick: () => { closeModal(); call('torrent_pause', { key: t.key }).then(() => pollTorrents(true)).catch(showError); } }, 'Stop sharing'));
  if (t.state === 'done' && S.settings.torrent_seed) actions.push(h('button', { class: 'btn', onclick: () => { closeModal(); call('torrent_resume', { key: t.key }).then(() => pollTorrents(true)).catch(showError); } }, 'Share again'));
  actions.push(h('button', { class: 'btn', onclick: () => call('open_folder', { path: t.folder }).catch(showError) }, 'Open folder'));
  actions.push(h('button', { class: 'btn', onclick: () => changeCover(t) }, 'Change cover…'));
  if (t.cover) actions.push(h('button', { class: 'btn', onclick: () => resetCover(t) }, 'Reset cover'));
  actions.push(h('button', { class: 'btn danger', onclick: () => { closeModal(); removeTorrent(t); } }, 'Remove'));
  const front = h('div', { class: 'case-front' });
  fillArt(front, [front], { torrent: t, name: t.name });
  const flow = flowPanelEl(`t:${t.key}`, true, t.total_bytes ? `${torrentPct(t).toFixed(1)}%` : '');
  const rebuilding = openTorrent && openTorrent.key === t.key && modalOpen();
  const origin = fromEl && !rebuilding ? fromEl.getBoundingClientRect() : null;
  showModal(h('div', { class: `case ${rebuilding ? 'no-anim' : origin ? 'flip' : ''}` }, front,
    h('div', { class: 'liner' },
      h('h2', {}, t.name),
      h('div', { class: 'sub' }, 'Torrent download'),
      h('dl', { class: 'facts' }, facts),
      flow.panel,
      updatesSection(webForTorrent(t)?.updates),
      h('div', { class: 'actions' }, actions))), true, () => { openTorrent = null; });
  openTorrent = { key: t.key, layout: torrentLayout(t, rows), cells, flowPct: flow.pct };
  flipFrom(front, origin);
}

async function openSpeedSettings() {
  const field = (label, kbps) => {
    const unlimited = h('input', { type: 'checkbox', checked: !kbps });
    const amount = h('input', { type: 'number', min: '0.1', step: '0.1', value: kbps ? +(kbps / 1024).toFixed(1) : '', placeholder: 'MB/s', disabled: !kbps });
    unlimited.addEventListener('change', () => { amount.disabled = unlimited.checked; if (!unlimited.checked) amount.focus(); });
    const row = h('div', { class: 'speed-row' },
      h('span', { class: 'speed-label' }, label),
      h('label', { class: 'speed-unlimited' }, unlimited, ' No limit'),
      h('span', { class: 'speed-amount' }, amount, ' MB/s'));
    return { row, read: () => (unlimited.checked ? 0 : Math.max(1, Math.round((parseFloat(amount.value) || 0) * 1024))) };
  };
  const down = field('Download', S.settings.torrent_down_kbps || 0);
  const up = field('Upload', S.settings.torrent_up_kbps || 0);
  const share = h('input', { type: 'checkbox', checked: !!S.settings.torrent_seed });
  const extra = h('div', { class: 'speed-settings' }, down.row, up.row,
    h('p', { class: 'speed-hint' }, 'Limits apply to all downloads together, straight away. Keeping some upload helps downloads stay fast.'),
    h('div', { class: 'speed-row share-row' },
      h('span', { class: 'speed-label' }, 'Sharing'),
      h('label', { class: 'speed-unlimited' }, share, ' Keep sharing after a download finishes')),
    h('p', { class: 'speed-hint' }, 'Off: a finished download stops uploading and shows as Done. On: it keeps uploading to others while the app is open.'));
  const choice = await dialog('Speed and sharing', '', [['Cancel', ''], ['Save', 'primary', 'save']], extra);
  if (choice !== 'save') return;
  const downKbps = down.read(), upKbps = up.read();
  try {
    if (share.checked !== !!S.settings.torrent_seed) {
      await call('torrent_set_seeding', { on: share.checked });
      S.settings.torrent_seed = share.checked;
      pollTorrents(true);
    }
    await call('torrent_set_limits', { downKbps, upKbps });
    S.settings.torrent_down_kbps = downKbps;
    S.settings.torrent_up_kbps = upKbps;
    renderLocation();
    toast('Settings saved', `Download: ${downKbps ? fmtBytes(downKbps * 1024) + '/s' : 'no limit'} · Upload: ${upKbps ? fmtBytes(upKbps * 1024) + '/s' : 'no limit'} · Sharing ${S.settings.torrent_seed ? 'on' : 'off'}`, 'ok');
  } catch (e) { showError(e); }
}

async function changeCover(t) {
  const path = await call('pick_cover_image').catch(showError);
  if (!path) return;
  try {
    await call('torrent_set_cover', { name: t.name, path });
    closeModal();
    await pollTorrents(true);
    const updated = S.dl.list.find((x) => x.key === t.key);
    if (updated) openTorrentCase(updated);
  } catch (e) { showError(e); }
}

async function resetCover(t) {
  await call('torrent_reset_cover', { name: t.name }).catch(showError);
  closeModal();
  toast('Cover reset', 'Looking for a new cover', '');
  await pollTorrents(true);
}

let torrentTimer = null;
async function pollTorrents(force) {
  let list;
  try { list = await call('torrent_list'); } catch { return; }
  const signature = list.map((t) => `${t.key}:${t.state}:${t.name}:${t.info_hash || ''}:${t.cover || ''}`).join('|');
  const webStatesChanged = syncWebTransferStates(list);
  const changed = signature !== S.dl.signature || webStatesChanged;
  S.dl.list = list;
  S.dl.signature = signature;
  recordTorrentFlow(list);
  if (S.mode === 'download') {
    if (changed || force) renderDownloadContent();
    else updateTorrentSleeves();
  }
  refreshOpenTorrent();
  if (!S.queue.current && !S.updating) renderDeck();
}

/** Redraw the covers, filters and dock. The field the user types in is never rebuilt, so a half-typed link or title stays put. */
function renderDownloadContent() {
  renderFilters();
  renderPages();
  renderDeck();
}

/** Update rings and labels in place every second instead of rebuilding the pages. */
function updateTorrentSleeves() {
  for (const t of S.dl.list) {
    const el = document.querySelector(`.card[data-key="${CSS.escape(`d-${t.key}`)}"]`);
    if (!el) continue;
    const pct = torrentPct(t);
    const cover = el.querySelector('.cover');
    cover?.style.setProperty('--p', pct);
    const label = el.querySelector('.cover-pct');
    if (label) setText(label, `${pct.toFixed(0)}%`);
    const meta = el.querySelector('.meta-text');
    if (meta) setText(meta, torrentMeta(t));
  }
}

function startTorrentPolling() {
  clearInterval(torrentTimer);
  torrentTimer = setInterval(() => {
    // poll every second while the tab is open or something is moving; otherwise every 5 s
    const busy = S.dl.list.some((t) => TORRENT_ACTIVE.includes(t.state));
    if (S.mode === 'download' || busy || Date.now() % 5000 < 1000) pollTorrents(false);
  }, 1000);
}

async function refreshMove(animate) {
  const m = S.move;
  const libs = await call('list_libraries').catch(() => []);
  m.libraries = libs;
  const fix = (p) => libs.find((l) => samePath(l.path, p))?.path || null;
  const gamesIn = (lib) => S.games.filter((g) => samePath(g.library_root, lib)).length;
  m.from = fix(m.from) || fix(S.settings.move_from) || libs.slice().sort((a, b) => gamesIn(b.path) - gamesIn(a.path))[0]?.path || null;
  m.to = fix(m.to) || fix(S.settings.move_to);
  if (!m.to || samePath(m.to, m.from)) m.to = libs.find((l) => !samePath(l.path, m.from))?.path || null;
  await loadMoveState();
  S.steamRunning = await call('steam_running').catch(() => false);
  m.loaded = true;
  renderAll(animate === true);
}

async function loadMoveState() {
  S.move.installed = S.move.to ? await call('library_state', { library: S.move.to }).catch(() => ({})) : {};
}

async function setMoveFrom(path) {
  S.move.from = path;
  S.settings.move_from = path;
  if (samePath(S.move.to, path)) S.move.to = S.move.libraries.find((l) => !samePath(l.path, path))?.path || null;
  saveSettings();
  await loadMoveState();
  renderAll(true);
}

async function setMoveTo(path) {
  S.move.to = path;
  S.settings.move_to = path;
  saveSettings();
  await loadMoveState();
  renderAll();
}

async function setMode(mode) {
  if (S.mode === mode) return;
  S.mode = mode;
  S.filter = 'all';
  resetSmart();
  renderAll(true);
  if (mode === 'restore') await refreshRestore(true);
  if (mode === 'move') await refreshMove(true);
  if (mode === 'download') {
    if (!S.dl.dir) S.dl.dir = S.settings.download_dir || await call('torrent_default_dir').catch(() => null);
    renderLocation();
    await pollTorrents(true);
  }
}

// ------------------------------------------------------------------------------------------ modal, dialog, toast

let modalOnClose = null;
let closeTimer = null;
function showModal(content, closable = true, onClose = null) {
  const root = $('#modalRoot');
  clearTimeout(closeTimer);          // a dialog opened while another one is closing takes its place
  root.classList.remove('closing', 'hidden');
  if (closable) content.append(h('button', { class: 'case-close', 'aria-label': 'Close', onclick: closeModal }, '✕'));
  root.replaceChildren(content);
  root.onclick = (e) => { if (closable && e.target === root) closeModal(); };
  modalOnClose = onClose;
}
function closeModal() {
  const root = $('#modalRoot');
  const cb = modalOnClose; modalOnClose = null;
  if (!root.classList.contains('hidden')) {
    root.classList.add('closing');
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      root.classList.add('hidden');
      root.classList.remove('closing');
      root.replaceChildren();
    }, reducedMotion() ? 0 : 140);
  }
  if (cb) cb();
}
const modalOpen = () => { const r = $('#modalRoot'); return !r.classList.contains('hidden') && !r.classList.contains('closing'); };

/** buttons: [[label, style, value]] - resolves with the clicked button's value (or label). */
function dialog(title, text, buttons, extra) {
  return new Promise((resolve) => {
    const btns = buttons.map(([label, style, value]) => h('button', { class: `btn ${style || ''}`, onclick: () => { resolve(value ?? label); closeModal(); } }, label));
    // resolve before closing: closing a dialog any other way (✕, Esc, backdrop) resolves it with null
    showModal(h('div', { class: 'dialog' }, h('h2', {}, title), h('p', {}, text), extra || null, h('div', { class: 'actions' }, btns)), true, () => resolve(null));
  });
}

function toast(title, text, kind = '') {
  const life = kind === 'err' ? 10000 : 6000;
  const el = h('div', { class: `toast ${kind}`, style: `--life:${life}ms`, onclick: () => dismiss() }, h('b', {}, title), h('span', {}, text));
  const dismiss = () => { el.classList.add('out'); setTimeout(() => el.remove(), 260); };
  $('#toasts').append(el);
  setTimeout(dismiss, life);
}

function showError(e) {
  const msg = typeof e === 'string' ? e : e?.message || JSON.stringify(e);
  toast('Something went wrong', msg, 'err');
  return null;
}

// ------------------------------------------------------------------------------------------ updates

async function checkForUpdate(manual) {
  try {
    const u = await call('check_update');
    S.update = u;
    const pill = $('#updatePill');
    if (u) {
      pill.replaceChildren(icon('download'), `Update ${u.version} available`);
      pill.classList.remove('hidden');
      if (manual) showUpdateDialog();
    } else {
      pill.classList.add('hidden');
      if (manual) toast('You\'re up to date', `Game Library ${S.version} is the latest version.`, 'ok');
    }
  } catch (e) {
    if (manual) toast('Couldn\'t check for updates', String(e), 'err');
    else console.warn('update check failed', e);
  }
}

async function showUpdateDialog() {
  const u = S.update;
  if (!u || S.updating) return;
  if (S.queue.current || S.queue.pending.length) {
    return dialog('Finish your transfers first', 'A backup or restore is still running. Update once the queue is empty so nothing is interrupted.', [['OK', 'primary']]);
  }
  const choice = await dialog(`Version ${u.version} is ready`,
    `${u.notes || 'A new version of Game Library is available.'}\n\nThe app will download it, install it and restart. Your backups and settings are not touched.`,
    [['Later', ''], ['Install & restart', 'primary', 'install']]);
  if (choice !== 'install') return;

  // Progress shows in the dock at the bottom.
  S.updating = { version: u.version, done: 0, total: 0, phase: 'download' };
  const pill = $('#updatePill');
  pill.replaceChildren('Updating…');
  pill.disabled = true;
  renderDeck();
  const offs = [
    await S.api.listen('update-progress', (e) => {
      const [done, total] = e.payload;
      Object.assign(S.updating, { done, total: total || 0 });
      renderDeck();
    }),
    await S.api.listen('update-installing', () => {
      S.updating.phase = 'install';
      renderDeck();
    }),
  ];
  try {
    await call('install_update');   // on success the installer takes over and the app restarts
  } catch (e) {
    offs.forEach((off) => off());
    S.updating = null;
    pill.replaceChildren(icon('download'), `Update ${u.version} available`);
    pill.disabled = false;
    renderDeck();
    showError(e);
  }
}

function renderUpdateDeck() {
  const u = S.updating;
  $('#stopBtn').disabled = true;
  const installing = u.phase === 'install';
  const pct = installing ? 100 : u.total ? (u.done / u.total) * 100 : 0;
  dockView({
    key: 'update', state: 'update', verb: 'Updating to', name: `v${u.version}`, p: pct,
    pctText: u.total || installing ? `${pct.toFixed(0)}%` : '',
    route: [{ label: 'GitHub', icon: 'globe' }, { label: 'This PC', icon: 'pc' }], art: [],
    stats: installing ? 'Installing. Game Library will restart by itself'
      : u.total ? `Downloading from GitHub · ${fmtBytes(u.done)} / ${fmtBytes(u.total)}` : 'Connecting to GitHub',
    file: installing ? 'Your backups and settings are not touched.' : '',
  });
}

// ------------------------------------------------------------------------------------------ events & boot

// ------------------------------------------------------------------------------------------ the Download page's one input

/* On the Download page the search box in the top bar is the only text field. What Enter does depends on what is in it:
   a magnet link starts a download, a title searches the chosen website (the list filters as you type either way),
   and with no website chosen a title offers to add one. The website is a chip on the right of the field. */

const isMagnet = (v) => /^magnet:\?/i.test(String(v).trim());

function smartKind() {
  if (S.mode !== 'download') return 'filter';
  const v = $('#search').value.trim();
  return !v ? 'empty' : isMagnet(v) ? 'magnet' : 'title';
}

const shortSite = (library) => (library.title.length > 22 ? `${library.title.slice(0, 21)}…` : library.title);

/** Update the field's chrome (icon, placeholder, chip, action) without rebuilding the input, so typing is never interrupted. */
function renderSmartField() {
  const box = $('#searchBox'), input = $('#search');
  const smart = S.mode === 'download';
  const kind = smartKind();
  const library = activeWebLibrary();
  box.classList.toggle('smart', smart);
  box.dataset.kind = kind;
  const placeholder = smart ? 'Paste a magnet link or search a title' : 'Search';
  if (input.placeholder !== placeholder) input.placeholder = placeholder;
  const use = $('#searchIcoUse');
  const href = kind === 'magnet' ? '#i-magnet' : '#i-search';
  if (use.getAttribute('href') !== href) use.setAttribute('href', href);
  if (!smart) return;

  const chipText = library ? shortSite(library) : 'Add website';
  setText($('#siteChipText'), chipText);
  $('#siteChip').title = library ? `Searching ${library.source_url}` : 'Add a website to search by title';
  $('#siteChip').classList.toggle('empty', !library);
  $('#siteChip').hidden = kind === 'title' && !library;

  const go = $('#smartGo');
  go.hidden = kind !== 'magnet' && kind !== 'title';
  go.disabled = !!S.dl.searching;
  go.classList.toggle('primary', kind === 'magnet' || (kind === 'title' && !!library));
  const label = S.dl.searching ? 'Searching' : kind === 'magnet' ? 'Download' : library ? 'Search' : 'Add website';
  if (go.dataset.k !== label) { go.dataset.k = label; go.replaceChildren(label, icon('enter')); }
}

function onSmartInput() {
  const v = $('#search').value;
  if (S.mode === 'download') {
    const kind = smartKind();
    S.dl.link = kind === 'magnet' ? v.trim() : '';
    S.dl.siteQuery = kind === 'title' ? v.trim() : '';
    S.search = kind === 'title' ? v : '';
  } else {
    S.search = v;
  }
  renderPages(true);
  renderFilters();
  renderSmartField();
}

function clearSmart() {
  const input = $('#search');
  if (input.value) input.value = '';
  S.search = ''; S.dl.link = ''; S.dl.siteQuery = '';
  renderSmartField();
}

/** Entering or leaving the Download page starts the field empty, so a search for a game is never read as a download. */
function resetSmart() {
  clearSmart();
}

/** What Enter (or the button) does with the field right now. */
function smartGo() {
  const kind = smartKind();
  if (kind === 'magnet') return startDownload();
  if (kind === 'title') return activeWebLibrary() ? searchWebsite() : openWebsiteLibraryDialog();
}

function bindSmartField() {
  const input = $('#search'), box = $('#searchBox');
  input.addEventListener('input', onSmartInput);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && S.mode === 'download') { e.preventDefault(); smartGo(); }
    else if (e.key === 'Escape') {
      if (input.value) { input.value = ''; onSmartInput(); } else input.blur();
    }
  });
  box.addEventListener('mousedown', (e) => { if (e.target === box) { e.preventDefault(); input.focus(); } });
  $('#smartGo').addEventListener('click', smartGo);
  $('#siteChip').addEventListener('click', (e) => openSiteMenu(e.currentTarget));
}

// ------------------------------------------------------------------------------------------ popover menus

let popover = null;

function closePopover(refocus) {
  if (!popover) return;
  const { pop, anchor, off } = popover;
  popover = null;
  off();
  anchor.setAttribute('aria-expanded', 'false');
  pop.classList.add('out');
  setTimeout(() => pop.remove(), reducedMotion() ? 0 : 120);
  if (refocus) anchor.focus();
}

/** Open a small menu under `anchor`. `build(pop)` fills it. Closes on Esc, on a click outside, and after a choice. */
function openPopover(anchor, build, { align = 'right' } = {}) {
  if (popover && popover.anchor === anchor) return closePopover();
  closePopover();
  const pop = h('div', { class: 'popover', role: 'menu' });
  build(pop);
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const left = align === 'right' ? r.right - w : r.left;
  pop.style.left = `${Math.max(8, Math.min(left, window.innerWidth - w - 8))}px`;
  pop.style.top = `${r.bottom + 6}px`;
  anchor.setAttribute('aria-expanded', 'true');
  const outside = (e) => { if (!pop.contains(e.target) && !anchor.contains(e.target)) closePopover(); };
  const keys = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...pop.querySelectorAll('[role="menuitem"]:not(:disabled)')];
    if (!items.length) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
  };
  document.addEventListener('pointerdown', outside, true);
  pop.addEventListener('keydown', keys);
  popover = { pop, anchor, off: () => document.removeEventListener('pointerdown', outside, true) };
  (pop.querySelector('[aria-checked="true"]') || pop.querySelector('[role="menuitem"]'))?.focus();
}

function menuItem({ icon: name, label, hint, checked, danger, onclick }) {
  const item = h('button', {
    class: `menu-item${danger ? ' danger' : ''}`, role: checked == null ? 'menuitem' : 'menuitemradio', 'aria-checked': checked == null ? null : String(!!checked),
    onclick: () => { closePopover(); onclick(); },
  },
    name ? icon(name) : h('span', { class: 'menu-pad' }),
    h('span', { class: 'menu-text' }, label),
    hint != null ? h('span', { class: 'menu-hint' }, hint) : null,
    checked ? icon('check', 'menu-check') : null);
  return item;
}

function openSiteMenu(anchor) {
  openPopover(anchor, (pop) => {
    const library = activeWebLibrary();
    pop.append(h('div', { class: 'menu-label' }, 'Search on'));
    pop.append(menuItem({ label: 'This page only', checked: !S.dl.libraryId, onclick: () => chooseSite(null) }));
    for (const entry of S.dl.libraries) {
      pop.append(menuItem({ icon: 'globe', label: entry.title, hint: entry.items.length, checked: entry.id === S.dl.libraryId, onclick: () => chooseSite(entry.id) }));
    }
    pop.append(h('div', { class: 'menu-sep' }));
    pop.append(menuItem({ icon: 'plus', label: 'Add website…', onclick: openWebsiteLibraryDialog }));
    if (library) {
      pop.append(menuItem({ icon: 'refresh', label: 'Refresh this website', onclick: refreshWebsiteLibrary }));
      pop.append(menuItem({ icon: 'x', label: 'Remove this website', danger: true, onclick: removeWebsiteLibrary }));
    }
  });
}

function chooseSite(id) {
  S.dl.libraryId = id;
  saveWebLibraries();
  renderAll(true);
}

function limitSummary() {
  return !S.settings.torrent_down_kbps && !S.settings.torrent_up_kbps ? 'no limit' : 'limited';
}

function openSaveMenu(anchor) {
  openPopover(anchor, (pop) => {
    const rate = (kbps) => (kbps ? `${fmtBytes(kbps * 1024)}/s` : 'no limit');
    pop.classList.add('wide');
    pop.append(
      h('div', { class: 'menu-label' }, 'Download folder'),
      h('div', { class: 'menu-value mono' }, S.dl.dir || 'Not chosen yet'),
      menuItem({ icon: 'folder', label: 'Change folder…', onclick: chooseDownloadDir }),
      h('div', { class: 'menu-sep' }),
      h('div', { class: 'menu-label' }, 'Speed and sharing'),
      h('div', { class: 'menu-value mono' }, `Download ${rate(S.settings.torrent_down_kbps)} · Upload ${rate(S.settings.torrent_up_kbps)} · Sharing ${S.settings.torrent_seed ? 'on' : 'off'}`),
      menuItem({ icon: 'gauge', label: 'Change speed and sharing…', onclick: openSpeedSettings }),
    );
  }, { align: 'left' });
}

// ------------------------------------------------------------------------------------------ flow

const legendNodes = (kind) => (kind === 'torrent'
  ? [h('i', { class: 'sw down' }), 'download', h('i', { class: 'sw up' }), 'upload']
  : kind === 'copy' ? [h('i', { class: 'sw down' }), 'speed'] : []);

let dockChart = null;
let dockFlowKey;

/** The Flow panel in the dock follows whatever the dock is showing: a copy, the downloads, a website file. */
function renderFlow(v) {
  const panel = $('#dockFlow');
  if (!dockChart) dockChart = new Flow.Chart($('#flowCanvas'));
  const f = v.flow || null;
  const key = f ? f.key : null;
  const mirror = !!(f && f.mirror);
  if (dockFlowKey !== key || dockChart.mirror !== mirror) { dockFlowKey = key; dockChart.setKey(key, { mirror }); }
  panel.classList.toggle('idle', !f);
  setText($('#flowPct'), v.pctText || '');
  const kind = f?.legend || '';
  if (panel.dataset.legend !== kind) { panel.dataset.legend = kind; $('#flowLegend').replaceChildren(...legendNodes(kind)); }
}

/** A Flow panel for the details of one download. */
function flowPanelEl(key, mirror, pctText) {
  const canvas = h('canvas', { role: 'img', 'aria-label': 'Speed over the last minute' });
  const pct = h('span', { class: 'flow-pct mono' }, pctText || '');
  const panel = h('section', { class: 'flow-panel' },
    h('div', { class: 'flow-head' }, h('span', { class: 'flow-title' }, 'Flow', pct), h('span', { class: 'legend mono' }, legendNodes(mirror ? 'torrent' : 'copy'))),
    canvas);
  const chart = new Flow.Chart(canvas);
  chart.setKey(key, { mirror });
  return { panel, pct, chart };
}

/** Feed the Flow history from the torrent list: one line per download and one for all of them together. */
function recordTorrentFlow(list) {
  let down = 0, up = 0, any = false;
  for (const t of list) {
    const live = TORRENT_ACTIVE.includes(t.state);
    if (live || t.state === 'seeding') Flow.record(`t:${t.key}`, t.down_bps, t.up_bps);
    else Flow.stop(`t:${t.key}`);
    if (live) any = true;
    down += t.down_bps; up += t.up_bps;
  }
  if (any || up > 0) Flow.record('torrents', down, up);
  else Flow.stop('torrents');
}

function bindUi() {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setMode(t.dataset.mode)));
  bindSmartField();
  $('#stopBtn').addEventListener('click', () => { if (S.queue.current) call('cancel_job', { id: S.queue.current.id }); });
  $('#version').addEventListener('click', () => checkForUpdate(true));
  $('#updatePill').addEventListener('click', showUpdateDialog);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popover) { e.preventDefault(); return closePopover(true); }
    if (e.key === 'Escape' && modalOpen()) return closeModal();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#search').focus(); return; }
  });

  const win = S.api.win;
  if (win) {
    $('#winMin').addEventListener('click', () => win.minimize());
    $('#winMax').addEventListener('click', () => win.toggleMaximize());
    $('#winClose').addEventListener('click', () => win.close());
    win.onCloseRequested?.(async (event) => {
      const downloading = S.dl.list.some((t) => TORRENT_ACTIVE.includes(t.state)) || S.dl.libraries.some((library) => library.items.some((item) => item.state === 'downloading'));
      if (!S.queue.current && !S.queue.pending.length && !downloading) return;
      event.preventDefault();
      if (!S.queue.current && !S.queue.pending.length) {
        const c = await dialog('Downloads are still running', 'Closing now interrupts active downloads. Torrent transfers can resume later; direct website downloads restart from the beginning.', [['Keep open', ''], ['Close anyway', 'danger', 'quit']]);
        if (c === 'quit') win.destroy();
        return;
      }
      const choice = await dialog('Stop the transfer and quit?', 'A transfer is still running. Everything copied so far is kept and you can resume it next time.', [['Keep running', ''], ['Stop & quit', 'danger', 'quit']]);
      if (choice !== 'quit') return;
      for (const j of S.queue.pending) await call('cancel_job', { id: j.id });
      if (S.queue.current) await call('cancel_job', { id: S.queue.current.id });
      setTimeout(() => win.destroy(), 400);
    });
  }
}

async function bindEvents() {
  await S.api.listen('queue', (e) => {
    const hadCurrent = S.queue.current?.id;
    S.queue = e.payload;
    if (S.queue.current?.id !== hadCurrent) S.progress = null;
    renderAll();
  });
  await S.api.listen('web-download-progress', (e) => onWebProgress(e.payload));
  await S.api.listen('progress', (e) => {
    S.progress = e.payload;
    Flow.record(`job-${e.payload.id}`, e.payload.speed || 0);
    renderProgress();
  });
  await S.api.listen('job-finished', async (e) => {
    const r = e.payload;
    S.lastResult = { ...r, at: Date.now() };
    Flow.stop(`job-${r.id}`);
    const kindWord = { backup: 'Backup', restore: 'Restore', verify: 'Check', move: 'Move' }[r.kind];
    if (r.outcome === 'success') toast(r.title, r.message, 'ok');
    else if (r.outcome === 'cancelled') toast(`${kindWord} stopped`, `${r.title}: ${r.message}`, '');
    else toast(`${kindWord} failed: ${r.title}`, r.message, 'err');
    if (r.kind === 'restore') await loadInstalled();
    else if (r.kind === 'move') {
      await loadGames();
      S.move.libraries = await call('list_libraries').catch(() => S.move.libraries);
      await loadMoveState();
    } else await loadBinder();
    renderAll();
  });
}

async function main() {
  if (!window.__TAURI__) await loadScript('mock.js');
  S.api = window.__TAURI__ ? tauriApi() : window.MockApi;
  bindUi();
  loadWebLibraries();
  await bindEvents();
  renderAll();

  try { S.version = await call('app_version'); $('#version').textContent = `v${S.version}`; } catch { /* ignore */ }
  S.settings = await call('get_settings').catch(() => ({}));
  S.queue = await call('queue_state').catch(() => S.queue);
  await loadGames();
  if (!S.settings.destination) {
    const found = await call('find_binders').catch(() => []);
    if (found.length) {
      S.settings.destination = found[0].path;
      saveSettings();
      toast('Found your backup drive', `Using ${found[0].path}. Click Change to pick another.`, 'ok');
    }
  }
  await loadBinder();
  S.loading = false;
  renderAll(true);
  resolveReady();

  setInterval(async () => {
    if (S.mode === 'backup') return;
    const running = await call('steam_running').catch(() => false);
    if (running !== S.steamRunning) { S.steamRunning = running; renderLocation(); }
  }, 4000);
  setInterval(() => { if (!S.queue.current && S.lastResult) renderDeck(); }, 15000);
  startTorrentPolling();

  if (S.settings.auto_update_check !== false) setTimeout(() => checkForUpdate(false), 2500);
}

// ------------------------------------------------------------------------------------------ opening

let resolveReady;
const appReady = new Promise((r) => { resolveReady = r; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The approved lockup is drawn once in index.html; stamp a copy into the splash and the sidebar. */
function stampLogos() {
  const tpl = $('#logo-tpl');
  document.querySelectorAll('[data-logo]').forEach((slot) => slot.append(tpl.content.cloneNode(true)));
  $('#brandLogo .st-trace')?.remove();
  $('#brandLogo').classList.add('pending');
}

/** Splash (played by intro.js), then the lockup travels to the sidebar while the
 *  app rises in behind it. Any click or key skips ahead. Whatever happens, the app is never left hidden. */
async function opening() {
  const splash = $('#stSplash'), body = document.body, brand = $('#brandLogo');
  const finish = () => { body.classList.remove('booting', 'entering'); brand.classList.remove('pending'); splash.remove(); };
  const still = /intro=(\d+)/.exec(location.hash);
  if (still) { playIntro(splash, { at: +still[1] }); return; }   // preview: hold the splash at one moment
  const safety = setTimeout(finish, 9000);
  try {
    let skipped = false;
    const skip = () => { skipped = true; splash.getAnimations({ subtree: true }).forEach((a) => a.finish()); };
    splash.addEventListener('click', skip, { once: true });
    addEventListener('keydown', skip, { once: true });
    await new Promise((done) => playIntro(splash, { onDone: done }));
    await Promise.race([appReady, sleep(1500)]);
    if (reducedMotion()) { await sleep(450); return finish(); }
    if (!skipped) await sleep(160);
    const logo = $('#stLogo');
    const from = logo.getBoundingClientRect(), to = brand.getBoundingClientRect();
    splash.classList.add('leaving');
    body.classList.remove('booting');
    body.classList.add('entering');
    logo.style.transformOrigin = '0 0';
    await logo.animate([
      { transform: 'none' },
      { transform: `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${to.width / from.width})` },
    ], { duration: 760, easing: 'cubic-bezier(0.65, 0, 0.25, 1)', fill: 'forwards' }).finished;
    finish();
  } catch (e) {
    console.warn('opening failed', e);
    finish();
  } finally {
    clearTimeout(safety);
  }
}

stampLogos();
opening();
main().catch((e) => { console.error(e); resolveReady(); });
