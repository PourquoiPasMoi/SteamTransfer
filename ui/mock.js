'use strict';
/* Design-preview stand-in for the Rust backend. Only loaded when ui/index.html is opened
   in a normal browser (no window.__TAURI__). Never used by the real app. */
(function () {
  const G = (app_id, name, size, build) => ({
    app_id, name, install_dir: name, size_on_disk: size, build_id: build, state_flags: 4, fully_installed: true,
    game_path: `C:\\Program Files (x86)\\Steam\\steamapps\\common\\${name}`, manifest_path: '', library_root: 'C:\\Program Files (x86)\\Steam',
    art_url: null, last_updated: 0,
  });
  const games = [
    G('2073620', 'Arena Breakout: Infinite', 98287476826, '26473477'),
    G('2406770', 'Bodycam', 74623415803, '26707677'),
    G('202970', 'Call of Duty: Black Ops II', 3255287346, '24784288'),
    G('212910', 'Call of Duty: Black Ops II - Zombies', 6012705432, '24784239'),
    G('1621690', 'Core Keeper', 871472227, '26332184'),
    G('221100', 'DayZ', 33337688237, '26403755'),
    G('548430', 'Deep Rock Galactic', 3963988601, '26107973'),
    G('2507950', 'Delta Force', 112779518896, '26555303'),
    G('534380', 'Dying Light 2: Reloaded Edition', 79268386234, '26404378'),
    G('2231380', 'Ghost Recon Breakpoint', 71163310039, '25349072'),
    G('4962020', 'No Body No Problem! Playtest', 3902882144, '26780520'),
    G('2139460', 'Once Human', 129400593069, '26444881'),
    G('739630', 'Phasmophobia', 44706808096, '25811160'),
    G('578080', 'PUBG: BATTLEGROUNDS', 56085479389, '26395528'),
    G('2444750', 'Shape of Dreams', 12879471087, '26040602'),
    G('1577120', 'The Quarry', 49828775749, '11105655'),
    G('2997360', 'The Other Side Demo', 11350740826, '22472975'),
    G('3041230', 'Windrose', 22415016556, '24803703'),
  ];
  // a few games live in a second library so the Move tab has something to show
  for (const id of ['2507950', '2139460', '578080']) {
    const g = games.find((x) => x.app_id === id);
    g.library_root = 'E:\\SteamLibrary';
    g.game_path = `E:\\SteamLibrary\\steamapps\\common\\${g.name}`;
  }
  const pkg = (id, status, build) => {
    const g = games.find((x) => x.app_id === id);
    return { path: `D:\\Steam Transfer\\${g.name} (App ${id})`, app_id: id, name: g.name, install_dir: g.name, build_id: build ?? g.build_id, status, bytes: g.size_on_disk, files: 1234, completed_at: '2026-11-20 21:14:03', art_url: null };
  };
  const packages = [
    pkg('2406770', 'incomplete'), pkg('202970', 'complete'), pkg('212910', 'complete'), pkg('1621690', 'complete'),
    pkg('534380', 'complete'), pkg('739630', 'complete'), pkg('3041230', 'complete'), pkg('548430', 'complete', '25900001'),
  ];
  const listeners = {};
  const emit = (name, payload) => (listeners[name] || []).forEach((cb) => cb({ payload }));
  const queue = { current: null, pending: [] };
  let nextId = 1;
  let timer = null;

  function startNext() {
    if (queue.current || !queue.pending.length) return;
    queue.current = queue.pending.shift();
    emit('queue', JSON.parse(JSON.stringify(queue)));
    const total = 6.4e9, files = 2140;
    let done = 0, step = 0;
    timer = setInterval(() => {
      done = Math.min(total, done + total / 60);
      step++;
      const speed = Math.max(20e6, 142e6 * (0.78 + 0.3 * Math.sin(step / 9) + 0.12 * Math.sin(step / 2.3) + (Math.random() - 0.5) * 0.14));
      emit('progress', { id: queue.current.id, app_id: queue.current.app_id, title: queue.current.title, stage: 'Copying', file: `Content\\Paks\\pakchunk${Math.floor(done / 1e8)}-WindowsNoEditor.pak`, bytes_done: done, bytes_total: total, files_done: Math.floor((done / total) * files), files_total: files, speed, eta_secs: (total - done) / speed });
      if (done >= total) finish('success');
    }, 250);
  }
  function finish(outcome) {
    clearInterval(timer);
    const j = queue.current;
    queue.current = null;
    if (outcome === 'success' && j.spec.kind === 'move') {
      const g = games.find((x) => x.app_id === j.app_id);
      g.library_root = j.spec.library;
      g.game_path = `${j.spec.library}\\steamapps\\common\\${g.name}`;
    }
    if (outcome === 'success' && j.spec.kind === 'backup') {
      const g = games.find((x) => x.app_id === j.app_id);
      const i = packages.findIndex((p) => p.app_id === j.app_id);
      const fresh = pkg(j.app_id, 'complete', g.build_id);
      if (i >= 0) packages[i] = fresh; else packages.push(fresh);
    }
    emit('job-finished', { id: j.id, kind: j.spec.kind, app_id: j.app_id, title: j.title, outcome, message: outcome === 'success' ? (j.spec.kind === 'move' ? `Moved to ${j.spec.library}. Start Steam - it will find the game there.` : 'Backup complete and verified.') : 'Stopped. Everything copied so far is kept.', files: 1, bytes: 1 });
    emit('queue', JSON.parse(JSON.stringify(queue)));
    setTimeout(startNext, 300);
  }

  // sample torrents for the Download tab
  let tNext = 10;
  let seeding = false;   // sharing after a download finishes: off unless turned on in the settings
  const T = (key, name, state, total, done, down) => ({ key, id: Number(key.slice(1)), name, state, total_bytes: total, progress_bytes: done, uploaded_bytes: 0, down_bps: down, up_bps: down ? 180e3 : 0, eta_secs: down ? (total - done) / down : null, peers: down ? 23 : 0, seeders: down ? 9 : 0, error: null, folder: 'C:\\Users\\You\\Downloads' });
  const torrents = [
    T('t1', 'debian-13.2.0-amd64-netinst.iso', 'downloading', 754e6, 301e6, 6.4e6),
    { ...T('t2', 'Big Buck Bunny (open movie)', 'done', 276e6, 276e6, 0), cover: 'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/1621690/library_600x900.jpg' },
    T('t3', 'Sintel 4K', 'paused', 4.1e9, 1.2e9, 0),
  ];
  // speeds wander like real ones: a slow swell, a faster ripple and some noise
  let tick = 0;
  const wobble = (seed, rate) => 0.7 + 0.35 * Math.sin(tick / rate + seed) + 0.15 * Math.sin(tick / 1.7 + seed * 2) + (Math.random() - 0.5) * 0.2;
  setInterval(() => {
    tick++;
    for (const t of torrents) {
      if (t.state === 'downloading') {
        t.base = t.base || t.down_bps || 5e6;
        t.down_bps = Math.max(0.15 * t.base, t.base * wobble(t.id, 5));
        t.up_bps = Math.max(0, 140e3 + 110e3 * Math.sin(tick / 7 + t.id) + (Math.random() - 0.5) * 40e3);
      } else if (t.state === 'seeding') {
        t.up_bps = Math.max(0, 70e3 + 55e3 * Math.sin(tick / 4 + t.id) + (Math.random() - 0.5) * 20e3);
      }
      if (t.state === 'downloading') {
        t.progress_bytes = Math.min(t.total_bytes, t.progress_bytes + t.down_bps);
        t.eta_secs = (t.total_bytes - t.progress_bytes) / t.down_bps;
        if (t.progress_bytes >= t.total_bytes) { t.state = seeding ? 'seeding' : 'done'; t.down_bps = 0; if (!seeding) t.up_bps = 0; }
      }
      if (t.state === 'fetching' && Math.random() < 0.3) { t.state = 'downloading'; t.total_bytes = 1.5e9; t.down_bps = 4.2e6; t.peers = 12; t.seeders = 4; t.id = Number(t.key.slice(1)); }
    }
  }, 1000);

  // website libraries: a made-up site whose search always finds one magnet for the title typed
  const hex40 = (s) => {
    let x = 2166136261, out = '';
    for (let i = 0; out.length < 40; i++) { x = Math.imul(x ^ (s.charCodeAt(i % s.length) + i), 16777619) >>> 0; out += x.toString(16).padStart(8, '0'); }
    return out.slice(0, 40);
  };
  const cdnUrl = (id) => `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${id}/library_600x900.jpg`;
  const COVERS = ['1621690', '548430', '739630', '2444750', '221100'];
  const KNOWN = { 'core keeper': '1621690', 'phasmophobia': '739630', 'deep rock galactic': '548430', 'dayz': '221100' };
  const coverFor = (s) => cdnUrl(KNOWN[s.trim().toLowerCase()] || COVERS[(s.length + s.charCodeAt(0)) % COVERS.length]);

  const handlers = {
    torrent_default_dir: () => 'C:\\Users\\You\\Downloads',
    torrent_list: () => JSON.parse(JSON.stringify(torrents)),
    torrent_add: ({ link }) => {
      const key = `t${tNext++}`;
      const n = /dn=([^&]+)/.exec(link);
      const x = /xt=urn:btih:([0-9a-fA-F]{40})/.exec(link);
      torrents.push({ ...T(key, n ? decodeURIComponent(n[1].replace(/\+/g, ' ')) : 'Fetching torrent info…', 'fetching', 0, 0, 0), id: null, info_hash: x ? x[1].toLowerCase() : null });
      return key;
    },
    inspect_web_source: ({ url }) => {
      let u;
      try { u = new URL(url); } catch { throw 'That is not a web address. Include https:// at the start.'; }
      return { source_url: u.href, title: u.hostname.replace(/^www\./, ''), image: null };
    },
    search_web_source: ({ query }) => {
      if (/^(none|zzz)/i.test(query)) throw `No result on this website has "${query}" in its title.`;
      // a title with "plus" in it comes back with a few updates, the way some pages list them
      const updates = /plus/i.test(query) ? [...['Update v1.0 to v1.1', 'Update v1.1 to v1.2', 'Hotfix 3'].map((name) => ({ name, kind: 'magnet', url: `magnet:?xt=urn:btih:${hex40(`${query}${name}`.toLowerCase())}&dn=${encodeURIComponent(`${query} ${name}`)}` })), { name: 'Update v1.2 to v1.3 (direct file)', kind: 'link', url: 'https://files.example.com/update-1-3' }] : [];
      return { name: query, url: `magnet:?xt=urn:btih:${hex40(query.toLowerCase())}&dn=${encodeURIComponent(query)}`, image: coverFor(query), kind: 'magnet', updates };
    },
    scrape_web_library: ({ url }) => ({ source_url: url, title: 'Sample website', image: null, scanned_pages: 1, items: [] }),
    download_web_file: ({ url, folder, name }) => new Promise((resolve) => {
      const total = 64 * 1024 * 1024;
      let downloaded = 0;
      const timer = setInterval(() => {
        downloaded = Math.min(total, downloaded + 4 * 1024 * 1024);
        const done = downloaded === total;
        emit('web-download-progress', { url, name, downloaded, total, state: done ? 'done' : 'downloading', path: done ? `${folder}\\${name}` : null });
        if (done) { clearInterval(timer); resolve(`${folder}\\${name}`); }
      }, 400);
    }),
    pick_torrent_file: () => null,
    pick_cover_image: () => null,
    torrent_set_cover: () => null,
    torrent_reset_cover: () => null,
    torrent_set_limits: () => null,
    torrent_set_seeding: ({ on }) => { seeding = on; for (const t of torrents) { if (t.total_bytes && t.progress_bytes >= t.total_bytes && ['seeding', 'done'].includes(t.state)) { t.state = on ? 'seeding' : 'done'; if (!on) t.up_bps = 0; } } return null; },
    torrent_pause: ({ key }) => { const t = torrents.find((x) => x.key === key); t.state = 'paused'; t.down_bps = 0; t.up_bps = 0; },
    torrent_resume: ({ key }) => { const t = torrents.find((x) => x.key === key); if (t.state === 'done') { t.state = 'seeding'; return; } t.state = 'downloading'; t.down_bps = 5.1e6; t.base = 5.1e6; t.peers = 18; },
    torrent_remove: ({ key }) => { const i = torrents.findIndex((x) => x.key === key); if (i >= 0) torrents.splice(i, 1); },
    torrent_downloading: () => torrents.some((t) => t.state === 'downloading'),
    app_version: () => '1.1.0',
    get_settings: () => ({ destination: 'D:\\' }),
    save_settings: () => null,
    queue_state: () => queue,
    scan_library: () => games,
    scan_binder: () => ({ root: 'D:\\Steam Transfer', exists: true, free_bytes: 412e9, packages: packages.slice().sort((a, b) => a.name.localeCompare(b.name)) }),
    find_binders: () => [{ path: 'D:\\Steam Transfer', free_bytes: 412e9 }],
    list_libraries: () => [{ path: 'C:\\Program Files (x86)\\Steam', free_bytes: 220e9 }, { path: 'E:\\SteamLibrary', free_bytes: 800e9 }],
    library_state: () => ({ '202970': { build_id: '24784288', partial: false }, '1621690': { build_id: '26000000', partial: false }, '739630': { build_id: '', partial: true } }),
    detect_library: ({ path }) => path,
    steam_running: () => false,
    pick_folder: () => 'D:\\',
    open_folder: () => null,
    open_link: ({ url }) => { window.open(url, '_blank', 'noopener'); return null; },
    // open index.html#update to preview the self-update flow
    check_update: () => (location.hash === '#update' ? { version: '2.0.2', notes: 'Preview of the update flow.' } : null),
    install_update: () => new Promise(() => {
      const total = 2.1e6;
      let done = 0;
      const t = setInterval(() => {
        done = Math.min(total, done + total / 12);
        emit('update-progress', [done, total]);
        if (done >= total) { clearInterval(t); emit('update-installing', null); }
      }, 250);
    }),
    enqueue: ({ spec, title, appId }) => {
      const id = nextId++;
      queue.pending.push({ id, spec, title, app_id: appId });
      emit('queue', JSON.parse(JSON.stringify(queue)));
      setTimeout(startNext, 100);
      return id;
    },
    cancel_job: ({ id }) => {
      if (queue.current?.id === id) { finish('cancelled'); return true; }
      queue.pending = queue.pending.filter((j) => j.id !== id);
      emit('queue', JSON.parse(JSON.stringify(queue)));
      return true;
    },
  };

  window.MockApi = {
    invoke: async (cmd, args) => {
      if (!handlers[cmd]) throw new Error(`mock: no handler for ${cmd}`);
      return handlers[cmd](args || {});
    },
    listen: async (name, cb) => {
      (listeners[name] = listeners[name] || []).push(cb);
      return () => { listeners[name] = listeners[name].filter((x) => x !== cb); };
    },
    win: null,
  };
})();
