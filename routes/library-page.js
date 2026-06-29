const fs = require('fs');
const path = require('path');
const { getThemeCSS, getThemeInitScript, getLogoSVG, getPlaceholderSVG } = require('../lib/theme');
const { parseFilename, formatBytes, formatDuration, getLangLabel, getDirectoryType, getLatestFiles, getShowStats, getImageOrientation, cleanFilenameTitle } = require('../lib/utils');
const { VIDEO_DIR, META_DIR, SUPPORTED_EXT, resolveVideoPath } = require('../lib/config');
const { loadSettings } = require('../lib/settings');
const { scrapers } = require('../lib/scrapers');
const { getFileInfo, getDirCounts, warmCache } = require('../lib/cache');

function formatThumbTime(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
    return `${m}:${String(s).padStart(2,'0')}`;
}

module.exports = function(app) {

app.get('/manifest.json', (req, res) => {
    res.json({
        name: 'VibeStream',
        short_name: 'VibeStream',
        start_url: '/',
        display: 'standalone',
        background_color: '#0f172a',
        theme_color: '#0f172a',
        icons: [
            {
                src: '/logo.svg',
                sizes: 'any',
                type: 'image/svg+xml',
                purpose: 'any maskable'
            }
        ]
    });
});

app.get('/logo.svg', (req, res) => {
    res.set('Content-Type', 'image/svg+xml');
    res.send(getLogoSVG(512));
});

app.get('/', async (req, res) => {
    let requestedDir = req.query.dir || '';
    if (requestedDir === '.') requestedDir = '';

    const targetDir = resolveVideoPath(requestedDir);
    if (!targetDir) return res.status(403).send('Access Denied');
    const cleanDir = requestedDir || '';

    const dirInfo = getDirectoryType(targetDir);

    try {
        const items = fs.readdirSync(targetDir, { withFileTypes: true });
        const directories = items.filter(i => i.isDirectory() && !['.metadata', '.appdata'].includes(i.name)).map(i => i.name);
        const files = items.filter(i => i.isFile() && SUPPORTED_EXT.includes(path.extname(i.name).toLowerCase())).map(i => i.name);

        if (req.query.format === 'json') {
            return res.json({
                dir: cleanDir,
                directories,
                files,
                dirType: dirInfo.type
            });
        }

        // Server-side pagination for flat (non-show/anime) folders with many files.
        // Shows/anime group by season and are excluded so episodes stay together.
        // Per-page size is remembered per-folder client-side (localStorage) and passed
        // back via the `perpage` query param (25 | 50 | 100 | all).
        const PER_PAGE_OPTIONS = [25, 50, 100];
        const perPageParam = req.query.perpage;
        const perPageAll = perPageParam === 'all';
        let pageSize = parseInt(perPageParam, 10);
        if (!PER_PAGE_OPTIONS.includes(pageSize)) pageSize = 25;
        const isFlat = (dirInfo.type !== 'shows' && dirInfo.type !== 'anime');
        const isPaginated = isFlat && !perPageAll && files.length > pageSize;
        let currentPage = 1;
        let totalPages = 1;
        let pageFiles = files;
        if (isPaginated) {
            // Stable alphabetical order so page boundaries are deterministic across requests.
            files.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
            totalPages = Math.ceil(files.length / pageSize);
            currentPage = parseInt(req.query.page, 10) || 1;
            if (currentPage < 1) currentPage = 1;
            if (currentPage > totalPages) currentPage = totalPages;
            pageFiles = files.slice((currentPage - 1) * pageSize, currentPage * pageSize);
        }

        const globalSettings = loadSettings();
        const globalQuality = globalSettings.stream_quality || 'native';
        const globalTheme = globalSettings.vibe_theme || 'dark';

        // Load actor registry, filtered to actors that appear in at least one meta file
        const actorsPath = path.join(META_DIR, 'actors.json');
        let actorsData = { nextId: 1, actors: {} };
        try { actorsData = JSON.parse(fs.readFileSync(actorsPath, 'utf8')); } catch(e) {}
        {
            const visibleActorIds = new Set();
            try {
                const metaFiles = fs.readdirSync(META_DIR).filter(f => f.endsWith('.meta'));
                for (const f of metaFiles) {
                    try {
                        const meta = JSON.parse(fs.readFileSync(path.join(META_DIR, f), 'utf8'));
                        if (meta.cast) meta.cast.forEach(id => visibleActorIds.add(id));
                    } catch(e) {}
                }
            } catch(e) {}
            const filtered = {};
            for (const [id, actor] of Object.entries(actorsData.actors)) {
                if (visibleActorIds.has(id)) filtered[id] = actor;
            }
            actorsData = { ...actorsData, actors: filtered };
        }

        let scraperOptionsHtml = `<option value="-1">Auto (All)</option>`;
        scrapers.forEach((s, index) => {
            if (s.disabled()) {
                scraperOptionsHtml += `<option value="${index}" disabled>${s.name} (Key Req.)</option>`;
            } else if (!s.types.includes(dirInfo.type) && dirInfo.type !== 'files') {
                scraperOptionsHtml += `<option value="${index}" disabled>${s.name} (Not for ${dirInfo.type})</option>`;
            } else {
                scraperOptionsHtml += `<option value="${index}">${s.name}</option>`;
            }
        });

        let html = `
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
            <title>VibeStream</title>
            <link rel="manifest" href="/manifest.json">
            <meta name="apple-mobile-web-app-capable" content="yes">
            <meta name="mobile-web-app-capable" content="yes">
            <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
            <meta name="apple-mobile-web-app-title" content="VibeStream">
            <link rel="icon" type="image/svg+xml" href="/logo.svg">
            <link rel="apple-touch-icon" href="/logo.svg">
            <meta name="theme-color" content="#0f172a">
            <style>
                ${getThemeCSS()}
                body { background: var(--bg); color: var(--text); font-family: system-ui, sans-serif; padding: 0; max-width: 1000px; margin: 0 auto; overflow-x: hidden; display: flex; flex-direction: column; height: 100vh; }

                #splash { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: var(--bg); z-index: 9999; display: flex; flex-direction: column; align-items: center; justify-content: center; transition: opacity 0.4s ease; pointer-events: none; }
                #splash h1 { color: var(--text); font-family: sans-serif; margin-top: 20px; letter-spacing: 2px; }

                .header-container { border-bottom: 2px solid var(--card); padding: 15px 2rem 10px; display: flex; gap: 15px; align-items: flex-start; flex-shrink: 0; flex-wrap: wrap; }
                .scroll-content { flex: 1; overflow-y: auto; padding: 0 2rem; }
                .header-logo { flex-shrink: 0; }
                .header-logo a { color: var(--text); text-decoration: none; display: flex; align-items: center; gap: 8px; font-size: 1.4rem; font-weight: bold; transition: 0.2s; }
                .header-logo a:hover { color: var(--accent); }

                .header-right { flex: 1; min-width: 260; display: flex; flex-direction: column; gap: 4px; }
                .header-top-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
                .header-path { font-size: 0.95rem; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
                .header-path span { color: var(--border); font-weight: normal; margin: 0 6px; }
                .header-summary { font-size: 0.85rem; color: var(--muted); white-space: nowrap; flex-shrink: 0; }

                .icon-btn { background: none; border: none; color: var(--muted); cursor: pointer; transition: 0.2s; text-decoration: none; padding: 4px; display: flex; align-items: center; justify-content: center; outline: none; }
                .icon-btn:hover { color: var(--text); transform: scale(1.1); }

                .header-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
                .controls-row { display: contents; }
                .scrape-select { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: 4px; font-size: 0.85rem; outline: none; transition: border-color 0.15s, outline 0.15s; }
                .scrape-select:focus { outline: 2px solid var(--accent); border-color: var(--accent); }
                .scrape-select option[disabled] { color: var(--muted); }

                .search-wrap { position: relative; flex: 1; min-width: 0; }
                .search-row { display: flex; align-items: center; gap: 10px; padding: 10px 2rem 10px; flex-shrink: 0; }
                .back-link { color: var(--accent); text-decoration: none; font-weight: bold; white-space: nowrap; font-size: 0.95rem; flex-shrink: 0; }
                .back-link:hover { color: var(--text); }
                .hotkey-footer { flex-shrink: 0; padding: 10px 2rem; text-align: center; font-size: 0.75rem; color: var(--muted); border-top: 1px solid var(--border); line-height: 1.8; }
                .hotkey-footer span { margin: 0 6px; }
                .pagination { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; justify-content: center; padding: 18px 0 24px; }
                .page-btn { min-width: 34px; text-align: center; padding: 6px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--card); color: var(--text); text-decoration: none; font-size: 0.85rem; font-weight: 600; transition: 0.15s; }
                .page-btn:hover { border-color: var(--accent); color: var(--accent); }
                .page-btn.page-current { background: var(--accent); color: #fff; border-color: var(--accent); cursor: default; }
                .page-btn.page-nav { font-weight: 700; }
                .page-btn.page-disabled { opacity: 0.35; pointer-events: none; }
                .page-ellipsis { color: var(--muted); padding: 0 2px; }
                .perpage-wrap { display: inline-flex; align-items: center; gap: 6px; margin-left: 10px; font-size: 0.8rem; color: var(--muted); }
                .perpage-wrap select { padding: 5px 6px; font-size: 0.8rem; }
                .search-box { width: 100%; padding: 12px; padding-right: 36px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); color: var(--text); font-size: 1rem; box-sizing: border-box;}
                .search-box:focus { outline: 2px solid var(--accent); }
                .search-clear { display: none; position: absolute; right: 10px; top: 50%; transform: translateY(-50%); background: none; border: none; color: var(--muted); font-size: 1.2rem; cursor: pointer; padding: 4px 6px; line-height: 1; }
                .search-clear:hover { color: var(--text); }

                #toast { position: fixed; top: 20px; right: 20px; background: #3b82f6; color: white; padding: 12px 24px; border-radius: 8px; font-weight: bold; transform: translateY(-50px); opacity: 0; transition: 0.3s; z-index: 1000; box-shadow: 0 10px 15px -3px rgba(0,0,0,0.5); }

                .grid { display: grid; gap: 12px; }
                .card { background: var(--card); border-radius: 10px; border: 2px solid transparent; transition: 0.1s; cursor: pointer; display: flex; flex-direction: column; overflow: hidden; }
                .card.highlighted { border-color: var(--accent); background: color-mix(in srgb, var(--card) 70%, var(--accent) 30%); transform: translateX(5px); }

                .back-card { background: transparent; box-shadow: none; border-radius: 0; }
                .back-card.highlighted { background: var(--card); border-color: var(--accent); transform: translateX(5px); border-radius: 8px; }

                .card-main { padding: 12px 20px; display: flex; justify-content: space-between; align-items: center; gap: 15px; }
                .card-drawer { background: color-mix(in srgb, var(--card) 85%, var(--bg) 15%); padding: 15px 20px; display: none; border-top: 1px solid var(--border); font-size: 0.85rem; color: var(--text); line-height: 1.5; cursor: default; }
                .drawer-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin-bottom: 15px;}
                .show-info-card { background: var(--card); border-radius: 12px; padding: 20px; margin-bottom: 20px; display: flex; gap: 20px; border: 1px solid var(--border); }
                .show-info-card .show-poster { width: 150px; flex-shrink: 0; border-radius: 8px; box-shadow: 0 4px 10px rgba(0,0,0,0.5); align-self: flex-start; }
                .show-info-card .show-details { flex: 1; min-width: 0; }
                .show-info-card .show-title { font-size: 1.4rem; font-weight: bold; margin: 0 0 6px; }
                .show-info-card .show-meta { font-size: 0.85rem; color: var(--muted); margin-bottom: 10px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
                .show-info-card .show-plot { font-size: 0.9rem; color: var(--muted); font-style: italic; line-height: 1.5; }
                .show-info-card .show-badge { padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: bold; }
                @media (max-width: 600px) {
                    .show-info-card { flex-direction: column; align-items: center; text-align: center; }
                    .show-info-card .show-poster { width: 200px; max-width: 100%; }
                    .show-info-card .show-meta { justify-content: center; }
                }

                .cast-tag { display: inline-flex; align-items: center; gap: 3px; background: var(--bg); border: 1px solid var(--border); border-radius: 12px; padding: 2px 8px; font-size: 0.75rem; margin: 2px; cursor: pointer; transition: 0.15s; }
                .cast-tag:hover { border-color: var(--accent); background: var(--card); }
                .cast-remove { cursor: pointer; color: var(--muted); font-weight: bold; margin-left: 2px; }
                .cast-remove:hover { color: #ef4444; }
                .actor-search-overlay { display:none; position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.7); z-index:999; align-items:center; justify-content:center; }
                .actor-search-box { background:var(--card); border-radius:12px; padding:20px; max-width:400px; width:90%; border:1px solid var(--border); }
                .actor-autocomplete { max-height:200px; overflow-y:auto; margin-top:8px; }
                .actor-autocomplete-item { padding:8px 10px; cursor:pointer; border-radius:4px; font-size:0.85rem; }
                .actor-autocomplete-item:hover, .actor-autocomplete-item.selected { background:var(--bg); color:var(--text); }
                .drawer-toolbar { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border); clear: both; }
                .drawer-toolbar .dt-btn { display: inline-flex; align-items: center; gap: 5px; padding: 5px 10px; font-size: 0.75rem; border-radius: 5px; border: 1px solid var(--border); background: transparent; color: var(--muted); cursor: pointer; transition: 0.15s; white-space: nowrap; }
                .drawer-toolbar .dt-btn:hover { color: var(--text); border-color: var(--text); background: var(--bg); }
                .drawer-toolbar .dt-btn svg { width: 14px; height: 14px; flex-shrink: 0; }
                .drawer-toolbar .dt-btn.dt-danger:hover { color: #ef4444; border-color: #ef4444; }

                .thumb-strip { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border); clear: both; }
                .thumb-wrap { position: relative; cursor: pointer; }
                .thumb-strip img { height: 80px; width: auto; object-fit: contain; border-radius: 4px; border: 2px solid transparent; transition: 0.15s; opacity: 0.85; display: block; }
                .thumb-wrap:hover img { border-color: var(--accent); opacity: 1; transform: scale(1.05); }
                .thumb-strip img.thumb-active { border-color: #10b981; opacity: 1; }
                .thumb-tc { position: absolute; bottom: 4px; right: 4px; background: rgba(0,0,0,0.75); color: #fff; font-size: 10px; padding: 1px 4px; border-radius: 3px; pointer-events: none; font-family: monospace; }
                .thumb-wrap::after { content: '🖼'; position: absolute; top: 3px; right: 3px; font-size: 10px; opacity: 0; transition: opacity 0.15s; pointer-events: none; }
                .thumb-wrap:hover::after { opacity: 0.7; }
                .thumb-generating { color: var(--muted); font-size: 0.8rem; padding: 8px 0; }

                .drawer-poster { border-radius: 6px; box-shadow: 0 4px 10px rgba(0,0,0,0.4); object-fit: contain; max-height: 200px; width: auto; float: right; margin: 0 0 10px 15px; }

                .poster-thumb { object-fit: contain; border-radius: 4px; box-shadow: 0 4px 6px rgba(0,0,0,0.3); pointer-events: none; }
                .poster-portrait { width: 50px; height: 75px; }
                .poster-landscape { width: 120px; height: 68px; }
                .info { flex-grow: 1; overflow: hidden; pointer-events: none; }
                .info h4 { margin: 0; font-size: 1.1rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                .info .sub-title { font-size: 0.75rem; color: var(--muted); margin-top: 2px; }
                .meta { font-size: 0.8rem; color: var(--muted); margin-top: 4px; }
                .resume-badge { color: var(--accent); font-weight: bold; margin-left: 8px; }
                .watched-badge { color: #10b981; font-weight: bold; margin-left: 8px; font-size: 0.75rem; }

                .btn-group { display: flex; gap: 8px; align-items: center; }
                .btn { padding: 6px 12px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 0.85rem; white-space: nowrap; border: none; cursor: pointer; }
                .btn-play { background: #10b981; color: white; }
                .btn-resume { background: #3b82f6; color: white; }
                .btn-restart { background: transparent; color: var(--muted); border: 1px solid var(--border); }
                .btn-restart:hover { color: var(--text); border-color: var(--text); }

                .folder-link { color: var(--folder); text-decoration: none; font-weight: bold; }
                .folder-link::before { content: "\uD83D\uDCC1 "; }

                .tabs-container { display: flex; gap: 5px; margin-bottom: 15px; overflow-x: auto; border-bottom: 2px solid var(--card); padding-bottom: 0; }
                .tab-item { background: transparent; padding: 10px 20px; text-align: center; cursor: pointer; color: var(--muted); font-weight: bold; border: none; border-bottom: 2px solid transparent; border-radius: 0; transition: 0.2s; white-space: nowrap; }
                .tab-item.active-tab { border-bottom-color: var(--accent); color: var(--text); background: var(--card); border-radius: 8px 8px 0 0; }
                .tab-item.highlighted { background: color-mix(in srgb, var(--card) 70%, var(--accent) 30%); border-bottom-color: var(--accent); color: var(--text); border-radius: 8px 8px 0 0; outline: none; transform: none; }

                #modal-overlay { display: none; position: fixed; top:0; left:0; width:100%; height:100%; background: rgba(0,0,0,0.8); z-index:100; align-items:center; justify-content:center; }
                .modal { background: var(--card); padding: 30px; border-radius: 12px; text-align: center; border: 1px solid #ef4444; }

                .dashboard { margin-bottom: 20px; }
                .dashboard-section { margin-bottom: 16px; }
                .dashboard-label { color: var(--muted); font-size: 0.75rem; font-weight: bold; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 8px; display: flex; align-items: center; gap: 8px; }
                .dash-clear-btn { background: none; border: 1px solid var(--border); color: var(--muted); cursor: pointer; font-size: 0.65rem; padding: 1px 6px; border-radius: 4px; opacity: 0.6; transition: 0.15s; }
                .dash-clear-btn:hover { opacity: 1; border-color: #ef4444; color: #ef4444; }
                .dashboard-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
                .dash-card { background: var(--card); border-radius: 8px; border: 2px solid transparent; transition: 0.1s; cursor: pointer; overflow: hidden; display: flex; flex-direction: column; text-decoration: none; color: var(--text); }
                .dash-card.highlighted { border-color: var(--accent); background: color-mix(in srgb, var(--card) 70%, var(--accent) 30%); transform: translateX(3px); }
                .dash-thumb { width: 100%; aspect-ratio: 16/9; object-fit: cover; display: block; background: var(--bg); }
                .dashboard-row { align-items: start; }
                .dash-info { padding: 8px 10px; }
                .dash-info h4 { margin: 0; font-size: 0.8rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                .dash-info .dash-sub { font-size: 0.7rem; color: var(--muted); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                .dash-empty { color: var(--muted); font-size: 0.85rem; font-style: italic; padding: 10px 0; }

                .dl-result-item { transition: 0.1s; }
                .dl-result-item:hover { background: color-mix(in srgb, var(--card) 80%, var(--accent) 20%); }
                #dl-results-container:focus { border-color: var(--accent) !important; box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent); }
            </style>
        </head>
        <body data-dir="${cleanDir}">
        ${getThemeInitScript(globalTheme)}
            <script>if(!window.location.search){var lp=localStorage.getItem('last_nav_path');if(lp&&lp!==""){window.location.replace("/?dir="+encodeURIComponent(lp));document.documentElement.style.display='none';}}</script>
            <script>(function(){if(${!isFlat})return;var p=new URLSearchParams(window.location.search);if(p.has('perpage'))return;var v=localStorage.getItem('vibe_perpage_'+${JSON.stringify(cleanDir)});if(v&&v!=='25'){p.set('perpage',v);if(!p.has('dir'))p.set('dir',${JSON.stringify(cleanDir)});window.location.replace('/?'+p.toString());document.documentElement.style.display='none';}})();</script>
            <div id="splash">
                ${getLogoSVG(100)}
                <h1>VIBE<span style="color:var(--accent)">STREAM</span></h1>
            </div>
            <script>if(sessionStorage.getItem('vibe_splash_seen')) document.getElementById('splash').style.display = 'none';</script>

            <div id="toast">Message</div>

            <div id="scan-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:100; align-items:center; justify-content:center;">
                <div class="modal" style="border-color:var(--accent); min-width:350px; max-width:450px;">
                    <h3 style="margin-top:0;">Rescan Metadata</h3>
                    <p style="color:var(--muted); font-size:0.85rem; line-height:1.6; text-align:left;">Fetch missing metadata from configured scrapers. A full library scan may take several minutes depending on size.</p>
                    <div style="margin-top:20px; display:flex; flex-direction:column; gap:10px;">
                        ${cleanDir ? `<button class="btn" style="background:#10b981; color:white; width:100%;" onclick="closeScanConfirm(); triggerFolderScan();">Scan Current Folder</button>` : ''}
                        <button class="btn" style="background:var(--accent); color:white; width:100%;" onclick="closeScanConfirm(); triggerLibraryScan();">Scan Entire Library</button>
                        ${cleanDir ? `<button class="btn" style="background:#ef4444; color:white; width:100%; margin-top:6px;" onclick="clearFolderMeta();">Clear Folder Metadata</button>` : ''}
                        <button class="btn" style="background:var(--border); color:var(--text); width:100%;" onclick="closeScanConfirm()">Cancel (Esc)</button>
                    </div>
                </div>
            </div>

            <div id="thumb-confirm-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:100; align-items:center; justify-content:center;">
                <div class="modal" style="border-color:var(--accent); min-width:350px; max-width:450px; text-align:center;">
                    <h3 style="margin-top:0;">Replace Poster?</h3>
                    <p style="color:var(--muted); font-size:0.85rem;">This video already has a scraped poster. Replace it with this thumbnail?</p>
                    <img id="thumb-confirm-preview" style="max-width:200px; border-radius:6px; margin:15px 0; box-shadow:0 4px 10px rgba(0,0,0,0.5);">
                    <div style="margin-top:15px; display:flex; gap:10px; justify-content:center;">
                        <button class="btn" style="background:var(--border); color:var(--text);" onclick="closeThumbConfirm()">Cancel (Esc)</button>
                        <button class="btn" style="background:#10b981; color:white;" onclick="confirmThumbSet()">Replace (Enter)</button>
                    </div>
                </div>
            </div>

            <div id="actor-tag-overlay" class="actor-search-overlay">
                <div class="actor-search-box">
                    <h3 style="margin-top:0;">Tag Actor</h3>
                    <input type="text" id="actor-tag-input" placeholder="Type actor name..." autocomplete="off" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text); box-sizing:border-box; font-size:0.95rem;">
                    <div id="actor-autocomplete" class="actor-autocomplete"></div>
                    <div style="margin-top:12px; display:flex; gap:10px; justify-content:center;">
                        <button class="btn" style="background:var(--border); color:var(--text);" onclick="closeTagActor()">Cancel</button>
                        <button class="btn" style="background:#10b981; color:white;" onclick="confirmTagActor()">Add</button>
                    </div>
                </div>
            </div>

            <div id="actor-search-overlay" class="actor-search-overlay">
                <div class="actor-search-box" style="max-width:500px;">
                    <h3 style="margin-top:0;">Search by Actor</h3>
                    <input type="text" id="actor-search-input" placeholder="Type actor name..." autocomplete="off" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text); box-sizing:border-box; font-size:0.95rem;">
                    <div id="actor-search-autocomplete" class="actor-autocomplete"></div>
                    <div style="margin-top:10px; display:flex; gap:8px; align-items:center;">
                        <label style="font-size:0.8rem; color:var(--muted);">Scope:</label>
                        <select id="actor-search-scope" style="font-size:0.8rem; padding:4px 8px; border-radius:4px; border:1px solid var(--border); background:var(--bg); color:var(--text);">
                            <option value="global">Global</option>
                            ${cleanDir ? `<option value="folder">This Folder</option><option value="recursive">Recursive</option>` : ''}
                        </select>
                    </div>
                    <div id="actor-search-results" style="margin-top:12px; max-height:300px; overflow-y:auto;"></div>
                    <div style="margin-top:12px; text-align:center;">
                        <button class="btn" style="background:var(--border); color:var(--text);" onclick="closeActorSearch()">Close</button>
                    </div>
                </div>
            </div>

            <div id="modal-overlay"><div class="modal" style="min-width:340px;">
                <h3 id="modal-msg">Delete Item?</h3>
                <div id="modal-actions" style="margin-top:16px; display:flex; flex-direction:column; gap:8px;">
                    <button id="clear-meta-btn" class="btn" style="background:var(--accent); color:white; width:100%; display:none;">Clear Metadata</button>
                    <button id="clear-meta-recursive-btn" class="btn" style="background:var(--accent); color:white; width:100%; display:none;">Clear All Metadata (Recursive)</button>
                    <div style="display:flex; gap:10px; justify-content:center; margin-top:4px;">
                        <button id="cancel-del" class="btn" style="background:var(--border); color:var(--text); flex:1;">Cancel (Esc)</button>
                        <button id="confirm-del" class="btn" style="background:#ef4444; color:white; flex:1;">Delete (Enter)</button>
                    </div>
                </div>
            </div></div>

            <div id="mkdir-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:100; align-items:center; justify-content:center;">
                <div class="modal" style="border-color:var(--accent); min-width:350px;">
                    <h3>Create New Folder</h3>
                    <input type="text" id="mkdir-name" placeholder="Folder name" autocomplete="off" style="width:100%; padding:12px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text); box-sizing:border-box; margin-top:10px; font-size:1rem;">
                    <p id="mkdir-err" style="color:#ef4444; display:none; font-size:0.85rem; margin:8px 0 0;"></p>
                    <div style="margin-top:20px; display:flex; gap:10px; justify-content:center;">
                        <button id="cancel-mkdir" class="btn" style="background:var(--border); color:var(--text);">Cancel (Esc)</button>
                        <button id="confirm-mkdir" class="btn" style="background:#10b981; color:white;">Create (Enter)</button>
                    </div>
                </div>
            </div>

            <div id="edit-title-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:100; align-items:center; justify-content:center;">
                <div class="modal" style="border-color:var(--accent); min-width:400px;">
                    <h3 id="edit-title-heading">Edit Title</h3>
                    <p id="edit-title-file" style="color:var(--muted); font-size:0.8rem; word-break:break-all; margin:5px 0 10px;"></p>
                    <div style="display:flex; gap:8px; margin-bottom:10px;">
                        <button id="edit-mode-title" class="btn" style="flex:1; padding:6px; font-size:0.8rem;" onclick="setEditMode('title')">Metadata Title</button>
                        <button id="edit-mode-rename" class="btn" style="flex:1; padding:6px; font-size:0.8rem;" onclick="setEditMode('rename')">Rename File</button>
                    </div>
                    <input type="text" id="edit-title-input" placeholder="Title" autocomplete="off" style="width:100%; padding:12px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text); box-sizing:border-box; font-size:1rem;">
                    <p id="edit-title-err" style="color:#ef4444; display:none; font-size:0.85rem; margin:8px 0 0;"></p>
                    <div style="margin-top:20px; display:flex; gap:10px; justify-content:center;">
                        <button class="btn" style="background:var(--border); color:var(--text);" onclick="closeEditTitle()">Cancel (Esc)</button>
                        <button class="btn" style="background:var(--accent); color:white;" onclick="confirmEditTitle()">Save (Enter)</button>
                    </div>
                </div>
            </div>

            <div id="move-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:100; align-items:center; justify-content:center;">
                <div class="modal" style="border-color:var(--accent); min-width:400px; max-width:500px; text-align:left;">
                    <h3 style="margin-top:0;">Move Item</h3>
                    <p id="move-item-name" style="color:var(--muted); font-size:0.85rem; word-break:break-all; margin:5px 0 15px;"></p>
                    <div style="font-size:0.8rem; color:var(--muted); margin-bottom:5px;">Select destination folder:</div>
                    <div id="move-breadcrumb" style="font-size:0.8rem; color:var(--accent); margin-bottom:10px; word-break:break-all;"></div>
                    <div id="move-folder-list" style="max-height:300px; overflow-y:auto; border:1px solid var(--border); border-radius:8px; background:var(--bg);"></div>
                    <p id="move-err" style="color:#ef4444; display:none; font-size:0.85rem; margin:8px 0 0;"></p>
                    <div style="margin-top:20px; display:flex; gap:10px; justify-content:center;">
                        <button class="btn" style="background:var(--border); color:var(--text);" onclick="closeMoveModal()">Cancel (Esc)</button>
                        <button id="confirm-move" class="btn" style="background:var(--accent); color:white;" onclick="confirmMove()">Move Here (Enter)</button>
                    </div>
                </div>
            </div>

            <div id="batch-rename-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:100; align-items:center; justify-content:center;">
                <div class="modal" style="border-color:var(--accent); min-width:440px; max-width:680px; text-align:left;">
                    <h3 style="margin-top:0;">Batch Rename Files</h3>
                    <p id="batch-rename-scope" style="color:var(--muted); font-size:0.85rem; margin:5px 0 15px;"></p>
                    <div style="display:flex; gap:10px; margin-bottom:12px;">
                        <div style="flex:1;">
                            <label style="display:block; font-size:0.75rem; color:var(--muted); margin-bottom:4px;">Find</label>
                            <input type="text" id="batch-find" placeholder="e.g. [Valenciano] " autocomplete="off" oninput="updateBatchPreview()" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text); box-sizing:border-box; font-size:0.9rem;">
                        </div>
                        <div style="flex:1;">
                            <label style="display:block; font-size:0.75rem; color:var(--muted); margin-bottom:4px;">Replace with</label>
                            <input type="text" id="batch-replace" placeholder="(leave empty to remove)" autocomplete="off" oninput="updateBatchPreview()" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text); box-sizing:border-box; font-size:0.9rem;">
                        </div>
                    </div>
                    <div id="batch-rename-summary" style="font-size:0.8rem; color:var(--muted); margin-bottom:6px;"></div>
                    <div id="batch-rename-preview" style="max-height:300px; overflow-y:auto; border:1px solid var(--border); border-radius:8px; background:var(--bg); padding:6px; font-size:0.78rem; font-family:monospace; line-height:1.4;"></div>
                    <p id="batch-rename-err" style="color:#ef4444; display:none; font-size:0.85rem; margin:8px 0 0;"></p>
                    <div style="margin-top:20px; display:flex; gap:10px; justify-content:center;">
                        <button class="btn" style="background:var(--border); color:var(--text);" onclick="closeBatchRename()">Cancel (Esc)</button>
                        <button id="batch-rename-confirm" class="btn" style="background:var(--accent); color:white;" onclick="confirmBatchRename()">Rename</button>
                    </div>
                </div>
            </div>

            <input type="file" id="upload-input" multiple accept=".mkv,.mp4,.avi,.mov" style="display:none;">
            <div id="upload-progress" style="display:none; position:fixed; bottom:20px; right:20px; background:var(--card); padding:20px; border-radius:12px; border:1px solid var(--border); z-index:1000; min-width:300px; box-shadow:0 10px 25px rgba(0,0,0,0.5);">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                    <strong id="upload-label">Uploading...</strong>
                    <span id="upload-pct">0%</span>
                </div>
                <div style="background:var(--bg); border-radius:4px; height:8px; overflow:hidden;">
                    <div id="upload-bar" style="background:var(--accent); height:100%; width:0%; transition:width 0.3s;"></div>
                </div>
                <div id="upload-detail" style="color:var(--muted); font-size:0.8rem; margin-top:5px;"></div>
            </div>

            <div id="install-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:100; align-items:center; justify-content:center;" onclick="this.style.display='none'">
                <div class="modal" style="border-color:var(--accent); max-width:400px;" onclick="event.stopPropagation()">
                    <h3>Install App</h3>
                    <div style="text-align:left; font-size:0.9rem; line-height:1.6; color:var(--text); margin: 20px 0;">
                        <strong>iOS (Safari):</strong> Tap the <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" style="vertical-align:middle; display:inline; stroke-width:2;"><path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8M16 6l-4-4-4 4M12 2v13"/></svg> Share icon and select <strong>"Add to Home Screen"</strong>.<br><br>
                        <strong>Android (Chrome):</strong> Tap the three dots and select <strong>"Install app"</strong> or <strong>"Add to Home Screen"</strong>.
                    </div>
                    <div style="border-top:1px solid var(--border); padding-top:15px; margin-top:10px; text-align:center;">
                        <a href="/extension" style="color:var(--accent); font-weight:600; text-decoration:none; font-size:0.95rem;">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" style="vertical-align:middle; stroke-width:2; margin-right:4px;"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="12" y2="12"/><line x1="15" y1="15" x2="12" y2="12"/></svg>
                            Browser Extension
                        </a>
                        <div style="font-size:0.8rem; color:var(--muted); margin-top:4px;">Send videos from any page to your server</div>
                    </div>
                    <button class="btn" style="background:var(--accent); color:white; width:100%; margin-top:15px;" onclick="document.getElementById('install-overlay').style.display='none'">Got it</button>
                </div>
            </div>

            <div id="thumb-preview-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.95); z-index:120; align-items:center; justify-content:center; cursor:pointer;" onclick="closeThumbPreview()">
                <img id="thumb-preview-img" style="max-width:95vw; max-height:95vh; object-fit:contain; border-radius:8px; margin-bottom:100px;">
                <div style="position:absolute; bottom:20px; color:var(--muted); font-size:0.8rem;">Press any key to close</div>
            </div>
            <div id="download-overlay" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:110; align-items:center; justify-content:center; padding:30px 0;">
                <div class="modal" style="border-color:var(--accent); min-width:400px; max-width:600px; text-align:left; max-height:calc(-100px + 100vh); margin-bottom:50px; overflow-y:auto;">
                    <h3 style="margin-top:0;">Search & Download</h3>
                    <p style="color:var(--muted); font-size:0.9rem;">Target folder: <strong style="color:var(--accent);">${cleanDir || 'Root'}</strong></p>

                    <div style="margin-bottom:15px;">
                        <label style="display:block; font-size:0.8rem; color:var(--muted); margin-bottom:5px;">Source</label>
                        <select id="dl-source-select" class="scrape-select" style="width:100%; padding:8px; font-size:1rem;" onchange="renderDownloadFields()">
                            <option value="">Select a source...</option>
                        </select>
                    </div>

                    <div id="dl-fields-container"></div>

                    <div id="dl-search-btn-container" style="display:none; margin-top:20px;">
                        <button id="dl-search-btn" class="btn" style="background:var(--accent); color:white; width:100%;" onclick="executeDownloadSearch()">Search (Enter)</button>
                    </div>

                    <div id="dl-subfolder-container" style="display:none; margin-top:15px; padding:10px 15px; background:var(--bg); border:1px solid var(--border); border-radius:8px;">
                        <label style="display:flex; align-items:center; gap:8px; cursor:pointer; font-size:0.9rem;">
                            <input type="checkbox" id="dl-create-subfolder" onchange="toggleSubfolderName()">
                            <span>Create subfolder for downloads</span>
                        </label>
                        <input type="text" id="dl-subfolder-name" class="search-box" style="width:100%; padding:8px; font-size:0.9rem; margin-top:8px; display:none;" placeholder="Folder name..." autocomplete="off">
                    </div>

                    <div id="dl-results-summary" style="display:none; margin-top:20px; padding:8px 15px; font-size:0.8rem; color:var(--muted); border:1px solid var(--border); border-bottom:none; border-radius:8px 8px 0 0; justify-content:space-between; align-items:center;"></div>
                    <div id="dl-results-container" tabindex="-1" style="max-height:60vh; overflow-y:auto; display:none; border:1px solid var(--border); border-radius:0 0 8px 8px; outline:none;">
                        <div id="dl-results-list"></div>
                    </div>

                    <div id="dl-batch-actions" style="display:none; margin-top:10px; gap:10px; align-items:center; flex-wrap:wrap;">
                        <button id="dl-select-all-btn" class="btn" style="background:var(--accent); color:white; font-size:0.8rem; padding:6px 14px;" onclick="toggleSelectAll()">Select All</button>
                        <button id="dl-download-selected-btn" class="btn" style="background:#10b981; color:white; font-size:0.8rem; padding:6px 14px;" onclick="downloadSelected()">Download Selected (0)</button>
                        <button id="dl-download-all-btn" class="btn" style="background:#3b82f6; color:white; font-size:0.8rem; padding:6px 14px;" onclick="downloadAll()">Download All</button>
                    </div>

                    <div style="margin-top:20px; display:flex; gap:10px; justify-content:flex-end;">
                        <button class="btn" style="background:var(--border); color:var(--text);" onclick="closeDownloadModal()">Close (Esc)</button>
                    </div>
                </div>
            </div>

            <div class="header-container">
                <div class="header-logo">
                    <a href="/" title="Go Home (Esc)" onclick="localStorage.removeItem('last_nav_path')">${getLogoSVG(32)} VibeStream</a>
                </div>
                <div class="header-right">
                    <div class="header-top-row">
                        <div class="header-path">${cleanDir ? `<span>/</span>${cleanDir}` : ''}</div>
                        <div class="header-summary">${files.length} Videos, ${directories.length} Folders</div>
                    </div>
                    <div class="header-controls">
                        <button class="icon-btn" onclick="document.getElementById('install-overlay').style.display='flex'" title="Install App">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z"/></svg>
                        </button>
                        <button class="icon-btn" onclick="openMkdirModal()" title="New Folder (C)">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 13h6m-3-3v6m-9 1V7a2 2 0 012-2h6l2 2h6a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>
                        </button>
                        <button class="icon-btn" onclick="openUploadPicker()" title="Upload Files (U)">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"/></svg>
                        </button>
                        <button class="icon-btn" onclick="window.location.reload()" title="Refresh Page (R)">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
                        </button>
                        <button class="icon-btn" onclick="confirmLibraryScan()" title="Rescan Metadata (L)">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 7v10c0 2 1 3 3 3h10c2 0 3-1 3-3V7c0-2-1-3-3-3H7C5 4 4 5 4 7z"/><path stroke-linecap="round" stroke-width="2" d="M8 8h8M8 12h8M8 16h4"/></svg>
                        </button>
                        <a href="/downloads" class="icon-btn" title="Downloads">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
                        </a>
                        <button class="icon-btn" onclick="openDownloadModal()" title="Search & Download (D)">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0zM10 7v3m0 0v3m0-3h3m-3 0H7"/></svg>
                        </button>
                        <button class="icon-btn" id="delete-btn" onclick="deleteSelected()" title="Delete Selected (Del)" disabled style="opacity:0.3; pointer-events:none;">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                        </button>
                        <a href="/settings" class="icon-btn" title="Settings">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"></path><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path></svg>
                        </a>
                        <span style="color:var(--border); margin: 0 2px;">|</span>
                        <select id="theme-select" class="scrape-select" onchange="updateTheme(this.value)">
                            <option value="dark">Dark</option>
                            <option value="light">Light</option>
                            <option value="ocean">Ocean</option>
                            <option value="forest">Forest</option>
                        </select>
                        <select id="quality-select" class="scrape-select" onchange="updateQuality(this.value)">
                            <option value="native">Q: Native</option>
                            <option value="medium">Q: Medium (720p)</option>
                            <option value="low">Q: Low (480p)</option>
                            <option value="ultralow">Q: Ultra Low (240p)</option>
                            <option value="lowest">Q: Lowest (144p)</option>
                            <option value="audio">Q: Audio Only</option>
                        </select>
                        <select id="dir-type-select" class="scrape-select" onchange="updateDirType(this.value)">
                            ${(cleanDir !== '' || dirInfo.inherited) ? `<option value="inherit" ${dirInfo.inherited ? 'selected' : ''}>Inherit (${dirInfo.type})</option>` : ''}
                            <option value="files" ${!dirInfo.inherited && dirInfo.type === 'files' ? 'selected' : ''}>Files</option>
                            <option value="movies" ${!dirInfo.inherited && dirInfo.type === 'movies' ? 'selected' : ''}>Movies</option>
                            <option value="shows" ${!dirInfo.inherited && dirInfo.type === 'shows' ? 'selected' : ''}>Shows</option>
                            <option value="anime" ${!dirInfo.inherited && dirInfo.type === 'anime' ? 'selected' : ''}>Anime</option>
                            <option value="anime-movies" ${!dirInfo.inherited && dirInfo.type === 'anime-movies' ? 'selected' : ''}>Anime Movies</option>
                        </select>
                    </div>
                </div>
            </div>

            <div class="search-row">
                ${cleanDir ? `<a href="/?dir=${encodeURIComponent(path.dirname(cleanDir))}" class="back-link" title="Back">&larr; Back</a>` : ''}
                <div class="search-wrap">
                    <input type="text" id="search-input" class="search-box" placeholder="Search..." autocomplete="off" style="padding-right:105px;">
                    <button class="search-clear" id="search-clear" onclick="clearSearch()" title="Clear search" style="right:100px;">&times;</button>
                    <button onclick="openActorSearch()" title="Search by Actor" style="position:absolute; right:100px; top:50%; transform:translateY(-50%); background:none; border:none; color:var(--muted); cursor:pointer; z-index:1; padding:2px 4px; font-size:0.85rem;" onmouseover="this.style.color='var(--text)'" onmouseout="this.style.color='var(--muted)'">
                        <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/></svg>
                    </button>
                    <span style="position:absolute; right:10px; top:50%; transform:translateY(-50%); display:flex; z-index:1;">
                        <button id="sort-badge" onclick="cycleSort()" title="Sort mode (O)" style="background:var(--accent); color:white; border:none; padding:3px 8px; border-radius:4px 0 0 4px; font-size:0.7rem; font-weight:bold; cursor:pointer; text-transform:uppercase; letter-spacing:0.5px;">Name</button>
                        <button id="sort-dir" onclick="toggleSortDir()" title="Toggle direction" style="background:var(--accent); color:white; border:none; border-left:1px solid rgba(255,255,255,0.3); padding:3px 5px; border-radius:0 4px 4px 0; font-size:0.7rem; cursor:pointer;">&#9650;</button>
                    </span>
                </div>
            </div>
            <div id="enhance-status" style="display:none; padding:8px 2rem; background:var(--card); border-bottom:1px solid var(--border);"></div>
            <div class="scroll-content">
            ${!cleanDir ? (() => {
                const latest = getLatestFiles(10);
                let latestHtml = '';
                if (latest.length > 0) {
                    latestHtml = latest.map(f => `
                        <a href="/player/${f.id}" class="dash-card nav-item" data-id="latest-${f.id}">
                            ${f.hasImage ? `<img src="/meta/${f.id}.png" class="dash-thumb" loading="lazy">` : `<div class="dash-thumb" style="display:flex;align-items:center;justify-content:center;color:var(--muted);">${getPlaceholderSVG()}</div>`}
                            <div class="dash-info"><h4 class="search-target">${f.title}</h4></div>
                        </a>`).join('');
                } else {
                    latestHtml = '<div class="dash-empty">No videos yet.</div>';
                }
                return `<div class="dashboard">
                    <div class="dashboard-section" id="dash-watched-section" style="display:none;">
                        <div class="dashboard-label">Continue Watching <button class="dash-clear-btn" onclick="clearWatchHistory()" title="Clear watch history">&times;</button></div>
                        <div class="dashboard-row" id="dash-watched"></div>
                    </div>
                    ${latest.length ? `<div class="dashboard-section" id="dash-latest-section">
                        <div class="dashboard-label">Latest Added <button class="dash-clear-btn" onclick="clearLatestAdded()" title="Hide latest added">&times;</button></div>
                        <div class="dashboard-row">${latestHtml}</div>
                    </div>` : ''}
                </div>`;
            })() : ''}
            <div id="media-grid">
                <div class="grid" style="margin-bottom: 15px;">`;

        for (const dir of (isPaginated && currentPage !== 1 ? [] : directories)) {
            const nextPath = cleanDir ? `${cleanDir}/${dir}` : dir;
            const safeId = Buffer.from(nextPath).toString('base64url');

            let dirMetaHtml = '';
            if (dirInfo.type === 'shows' || dirInfo.type === 'anime') {
                const stats = getShowStats(path.join(targetDir, dir));
                if (stats.episodes > 0) {
                    if (stats.seasons > 0) dirMetaHtml = `<span style="color:#10b981; font-weight:bold;">${stats.seasons} Seasons</span> &bull; ${stats.episodes} Episodes`;
                    else dirMetaHtml = `${stats.episodes} Episodes`;
                }
            }

            // Show item counts for subdirectories
            if (!dirMetaHtml) {
                const dirRealPathForCount = resolveVideoPath(nextPath) || path.join(targetDir, dir);
                const counts = getDirCounts(dirRealPathForCount);
                const parts = [];
                if (counts.dirs > 0) parts.push(`${counts.dirs} folder${counts.dirs !== 1 ? 's' : ''}`);
                if (counts.files > 0) parts.push(`${counts.files} video${counts.files !== 1 ? 's' : ''}`);
                if (parts.length) dirMetaHtml = parts.join(' &bull; ');
            }

            // Load folder display title from metadata
            const dirMetaPath = path.join(META_DIR, `${safeId}.meta`);
            let dirDisplayTitle = null;
            try {
                if (fs.existsSync(dirMetaPath)) {
                    const dirMeta = JSON.parse(fs.readFileSync(dirMetaPath, 'utf8'));
                    if (dirMeta.title) dirDisplayTitle = dirMeta.title;
                }
            } catch(e) {}

            const dirSortName = (dirDisplayTitle || dir).toLowerCase();
            const dirRealPath = resolveVideoPath(nextPath) || path.join(targetDir, dir);
            let dirMtime = '';
            let dirMtimeDisplay = '';
            try {
                const dstat = fs.statSync(dirRealPath);
                dirMtime = dstat.mtimeMs;
                dirMtimeDisplay = dstat.mtime.toISOString().split('T')[0];
            } catch(e) {}

            html += `
                <div class="card nav-item dir-item sortable-item" data-id="${safeId}" data-sort-name="${dirSortName.replace(/"/g, '&quot;')}" data-sort-added="${dirMtime}" data-sort-added-display="${dirMtimeDisplay}" data-sort-release="" data-sort-release-display="">
                    <div class="card-main">
                        <div class="info">
                            ${dirDisplayTitle ? `<a href="/?dir=${encodeURIComponent(nextPath)}" class="folder-link primary-action search-target dir-display-title">${dirDisplayTitle}</a>
                            <div class="meta"><span class="dir-original-name" style="color:var(--muted); font-size:0.75rem;">${dir}</span> &bull; ${dirMetaHtml}` :
                            `<a href="/?dir=${encodeURIComponent(nextPath)}" class="folder-link primary-action search-target">${dir}</a>
                            <div class="meta">${dirMetaHtml}`}
                                <span class="sort-display"></span>
                                <span id="lw-${safeId}"></span>
                            </div>
                        </div>
                    </div>
                </div>`;
        }

        html += `</div>`;

        // Warm cache in background for next visit
        warmCache(targetDir, cleanDir).catch(() => {});

        const filePromises = pageFiles.map(async (file) => {
            const relFilePath = cleanDir ? `${cleanDir}/${file}` : file;
            const filePath = path.join(targetDir, file);
            const safeId = Buffer.from(relFilePath).toString('base64url');
            const fileInfo = await getFileInfo(filePath, safeId);
            if (!fileInfo) return null;
            const ffprobe = fileInfo.ffprobe;
            const parsedName = parseFilename(file);

            const metaPath = path.join(META_DIR, `${safeId}.meta`);
            const imgPath = path.join(META_DIR, `${safeId}.png`);
            let scraped = null;
            let hasImage = false;
            if (fs.existsSync(metaPath)) {
                try { scraped = JSON.parse(fs.readFileSync(metaPath)); } catch(e){}
            }
            if (fs.existsSync(imgPath)) hasImage = true;

            // Auto-generate clean meta for files without metadata
            if (!scraped && dirInfo.type === 'files' && Object.keys(actorsData.actors).length > 0) {
                const fnNorm = file.replace(path.extname(file), '').replace(/[._]/g, ' ').toLowerCase();
                const cleanTitle = cleanFilenameTitle(file);
                const meta = { title: cleanTitle || file };
                meta.cast = [];
                for (const [id, actor] of Object.entries(actorsData.actors)) {
                    const actorLc = actor.name.toLowerCase();
                    const re = new RegExp('(?:^|\\s)' + actorLc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:\\s|$)');
                    if (re.test(fnNorm)) meta.cast.push(id);
                }
                if (meta.cast.length === 0) delete meta.cast;
                try { fs.writeFileSync(metaPath, JSON.stringify(meta)); scraped = meta; } catch(e) {}
            }

            // Check for existing time-series thumbnails
            const thumbs = [];
            for (let ti = 1; ti <= 12; ti++) {
                const tnum = String(ti).padStart(2, '0');
                if (fs.existsSync(path.join(META_DIR, `${safeId}.thumb_${tnum}.jpg`))) {
                    thumbs.push(tnum);
                }
            }
            let thumbTimes = {};
            const thumbTimesPath = path.join(META_DIR, `${safeId}.thumbtimes`);
            if (fs.existsSync(thumbTimesPath)) {
                try { thumbTimes = JSON.parse(fs.readFileSync(thumbTimesPath, 'utf-8')); } catch {}
            }

            const season = scraped?.season !== undefined ? scraped.season : (parsedName.season !== null ? parsedName.season : 'Unknown');
            const episode = scraped?.episode !== undefined ? scraped.episode : (parsedName.episode !== null ? parsedName.episode : '?');

            let displayTitle = file;
            let subTitleHTML = '';
            if (scraped && scraped.title) {
                displayTitle = scraped.title;
                subTitleHTML = `<div class="sub-title">${file}</div>`;
            }
            const thumbOrient = hasImage ? getImageOrientation(imgPath) : 'portrait';
            const thumbHTML = hasImage ? `<img src="/meta/${safeId}.png" class="poster-thumb poster-${thumbOrient}">` : '';

            const subLangs = ffprobe ? ffprobe.subTracks.map(t => getLangLabel(t.tags?.language, t.tags?.title)).join(', ') || 'None' : 'N/A';
            const audLangs = ffprobe ? ffprobe.audioTracks.map(t => getLangLabel(t.tags?.language, t.tags?.title)).join(', ') || 'None' : 'N/A';

            let badgeInfo = '';
            if (scraped) {
                if (scraped.source) badgeInfo += `<span style="background: var(--accent); color: white; padding: 1px 5px; border-radius: 3px; font-size: 0.65rem; margin-right: 5px; text-transform: uppercase;">${scraped.source}</span>`;
                if (scraped.rating && scraped.rating !== 'NR') badgeInfo += `<span style="border: 1px solid var(--muted); padding: 1px 4px; border-radius: 3px; font-size: 0.7rem; margin-right: 5px;">${scraped.rating}</span>`;
                if (scraped.genres) badgeInfo += `<span>${scraped.genres.split(',')[0]}</span> &bull; `;
            }

            const plotStr = scraped && scraped.plot ? `<p style="color:var(--muted); font-style:italic;">"${scraped.plot}"</p>` : '';

            const sortName = displayTitle.toLowerCase();
            const sortAdded = fileInfo.mtime;
            const sortAddedDisplay = fileInfo.mtimeDate;
            const sortRelease = scraped?.releaseDate || '';

            const cardHtml = `
                <div class="card nav-item video-item sortable-item" data-id="${safeId}" data-filename="${file.replace(/"/g, '&quot;')}" data-duration="${ffprobe ? ffprobe.duration : 0}" data-sort-name="${sortName.replace(/"/g, '&quot;')}" data-sort-added="${sortAdded}" data-sort-added-display="${sortAddedDisplay}" data-sort-release="${sortRelease}" data-sort-release-display="${sortRelease}">
                    <div class="card-main">
                        ${thumbHTML}
                        <div class="info">
                            <h4 class="search-target">${displayTitle}</h4>
                            ${subTitleHTML}
                            <div class="meta">
                                ${badgeInfo}
                                ${formatBytes(fileInfo.size)}
                                ${ffprobe ? `&bull; ${formatDuration(ffprobe.duration)}` : ''}
                                <span class="sort-display"></span>
                                <span class="resume-info" id="res-${safeId}"></span>
                            </div>
                        </div>
                        <div class="btn-group action-buttons" id="actions-${safeId}">
                            <a href="/player/${safeId}" class="btn btn-play primary-action">▶ Play</a>
                        </div>
                    </div>
                    <div class="card-drawer" id="drawer-${safeId}">
                        ${hasImage ? `<img src="/meta/${safeId}.png" class="drawer-poster">` : ''}
                        ${plotStr}
                        <div class="drawer-grid">
                            <div><strong>Release Date:</strong> ${scraped?.releaseDate || 'N/A'}</div>
                            <div><strong>Resolution:</strong> ${ffprobe ? ffprobe.resolution : 'N/A'}</div>
                            <div><strong>Bitrate:</strong> ${ffprobe ? formatBytes(ffprobe.bit_rate)+'/s' : 'N/A'}</div>
                            <div><strong>Upload:</strong> ${fileInfo.mtimeDate}</div>
                            <div><strong>Audio Tracks:</strong> ${audLangs}</div>
                            <div style="grid-column: 1 / -1;"><strong>Subtitles:</strong> ${subLangs}</div>
                            ${scraped?.source ? `<div><strong>Source:</strong> ${scraped.source}${scraped.channel ? ` &bull; ${scraped.channel}` : ''}</div>` : ''}
                        </div>
                        <div class="cast-section" id="cast-${safeId}" style="clear:both; margin-top:10px; padding-top:8px; border-top:1px solid var(--border);">
                            <strong style="font-size:0.8rem;">Cast:</strong>
                            <span class="cast-tags" id="cast-tags-${safeId}">
                                ${(scraped?.cast || []).map(id => {
                                    const a = actorsData.actors[id];
                                    return a ? `<span class="cast-tag" data-actor-id="${id}" onclick="searchByActor('${id}')">${a.name} <span class="cast-remove" onclick="event.stopPropagation(); untagActor('${safeId}','${id}',this.parentElement)">&times;</span></span>` : '';
                                }).join('')}
                            </span>
                            <button class="dt-btn" onclick="openTagActor('${safeId}')" title="Tag Actor" style="font-size:0.7rem; padding:2px 8px; margin-left:4px; vertical-align:middle;">+ Actor</button>
                        </div>
                        <div class="drawer-toolbar">
                            <button class="dt-btn" id="watched-btn-${safeId}" onclick="toggleWatched('${safeId}', ${ffprobe ? ffprobe.duration : 0})" title="Toggle Watched">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>
                                <span id="watched-label-${safeId}">Watched</span>
                            </button>
                            <button class="dt-btn" id="reset-pos-btn-${safeId}" onclick="resetPosition('${safeId}')" title="Reset Watch Position" style="display:none;">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
                                Reset Position
                            </button>
                            <button class="dt-btn" onclick="openEditTitleFor('${safeId}')" title="Edit Title (E)">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/></svg>
                                Edit Title
                            </button>
                            <button class="dt-btn" onclick="openMoveFor('${safeId}')" title="Move (M)">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/></svg>
                                Move
                            </button>
                            ${dirInfo.type === 'files' ? `
                            <button class="dt-btn" onclick="scanSingle('${safeId}')" title="Rescan Title">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
                                Rescan
                            </button>
                            <select id="scrape-src-${safeId}" class="scrape-select" style="display:none;"><option value="-1">Auto</option></select>
                            ` : `
                            <span style="display:inline-flex; align-items:center; gap:4px;">
                                <select id="scrape-src-${safeId}" class="scrape-select" style="font-size:0.75rem; padding:4px 6px;" onclick="event.stopPropagation()">
                                    ${scraperOptionsHtml}
                                </select>
                                <button class="dt-btn" onclick="scanSingle('${safeId}')" title="Scrape Metadata">
                                    <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>
                                    Scrape
                                </button>
                            </span>`}
                            ${scraped ? `<button class="dt-btn" onclick="deleteMeta('${safeId}')" title="Clear Metadata">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
                                Clear Meta
                            </button>` : ''}
                            <button class="dt-btn dt-danger" onclick="openDeleteFor('${safeId}')" title="Delete (Del)">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                                Delete
                            </button>
                            <button class="dt-btn" id="gen-thumbs-${safeId}" onclick="generateThumbs('${safeId}')" title="Generate Thumbnails">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>
                                ${thumbs.length > 0 ? 'Regenerate Thumbs' : 'Generate Thumbs'}
                            </button>
                            <button class="dt-btn" onclick="startEnhance('${safeId}','ffmpeg')" title="FFmpeg Enhance (denoise + sharpen)">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>
                                Enhance
                            </button>
                            <button class="dt-btn" onclick="startEnhance('${safeId}','upscale')" title="AI Upscale (Real-ESRGAN)">
                                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5v-4m0 4h-4m4 0l-5-5"/></svg>
                                AI Upscale
                            </button>
                        </div>
                        <div class="thumb-strip" id="thumbstrip-${safeId}" data-has-poster="${hasImage && scraped ? 'true' : 'false'}">
                            ${thumbs.map(n => {
                                const t = thumbTimes[n];
                                const tc = t != null ? formatThumbTime(t) : '';
                                return `<div class="thumb-wrap" onclick="thumbClick('${safeId}',${t || 0})" oncontextmenu="event.preventDefault();setThumb('${safeId}','${n}',this.querySelector('img'))">
                                    <img src="/meta/${safeId}.thumb_${n}.jpg?${Date.now()}" title="${tc ? tc + ' (right-click to set poster)' : 'Click to play'}">
                                    ${tc ? `<span class="thumb-tc">${tc}</span>` : ''}
                                </div>`;
                            }).join('')}
                        </div>
                    </div>
                </div>`;

            return { html: cardHtml, season, episode, file };
        });

        const resolvedFiles = (await Promise.all(filePromises)).filter(Boolean);

        if (dirInfo.type === 'shows' || dirInfo.type === 'anime') {
            const grouped = {};
            resolvedFiles.forEach(f => {
                if (!grouped[f.season]) grouped[f.season] = [];
                grouped[f.season].push(f);
            });

            const seasons = Object.keys(grouped).sort((a,b) => {
                if (a === 'Unknown') return 1;
                if (b === 'Unknown') return -1;
                return parseInt(a) - parseInt(b);
            });

            // Show info card (read from cache only — metadata is created during library scan)
            if (cleanDir && resolvedFiles.length > 0) {
                const showDirName = path.basename(targetDir);
                const showDirId = Buffer.from(cleanDir).toString('base64url');
                const showMetaPath = path.join(META_DIR, `${showDirId}.meta`);
                let showMeta = null;
                if (fs.existsSync(showMetaPath)) {
                    try { showMeta = JSON.parse(fs.readFileSync(showMetaPath)); } catch(e) {}
                }
                const showImgPath = path.join(META_DIR, `${showDirId}.png`);
                const hasShowImg = fs.existsSync(showImgPath);
                const showName = showMeta?.title || showDirName;
                const numSeasons = seasons.filter(s => s !== 'Unknown').length;

                html += `<div class="show-info-card">`;
                if (hasShowImg) html += `<img src="/meta/${showDirId}.png" class="show-poster">`;
                html += `<div class="show-details">
                    <div class="show-title">${showName}</div>
                    <div class="show-meta">
                        ${showMeta?.year ? `<span class="show-badge" style="background:var(--accent); color:white;">${showMeta.year}</span>` : ''}
                        ${showMeta?.rating && showMeta.rating !== 'NR' ? `<span class="show-badge" style="border:1px solid var(--muted); color:var(--text);">${showMeta.rating}</span>` : ''}
                        ${showMeta?.genres ? `<span>${showMeta.genres}</span>` : ''}
                        <span style="color:var(--border);">|</span>
                        ${numSeasons > 0 ? `<span>${numSeasons} Season${numSeasons !== 1 ? 's' : ''}</span> <span style="color:var(--border);">|</span>` : ''}
                        <span>${resolvedFiles.length} Episode${resolvedFiles.length !== 1 ? 's' : ''}</span>
                        <span style="color:var(--border);">|</span>
                        <span id="show-watched-count" style="color:var(--muted);">0 / ${resolvedFiles.length} watched</span>
                    </div>
                    ${showMeta?.plot ? `<div class="show-plot">"${showMeta.plot}"</div>` : ''}
                </div>`;
                html += `</div>`;
            }

            if (seasons.length > 0) {
                html += `<div class="tabs-container">`;
                seasons.forEach((s, idx) => {
                    const label = s === 'Unknown' ? 'Specials' : `Season ${s}`;
                    const epCount = grouped[s].length;
                    const activeClass = idx === 0 ? 'active-tab' : '';
                    html += `<div class="nav-item tab-item ${activeClass}" data-target="${s}">
                                <span class="primary-action">${label} <span style="font-size:0.75rem; color:var(--muted); font-weight:normal;">(${epCount})</span></span>
                             </div>`;
                });
                html += `<button class="icon-btn season-rename-btn" onclick="openBatchRename()" title="Rename Files" style="margin-left:auto; align-self:center;">
                            <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/></svg>
                         </button>`;
                html += `</div>`;

                seasons.forEach((s, idx) => {
                    html += `<div id="season-container-${s}" class="season-content" style="display: ${idx === 0 ? 'block' : 'none'};">`;
                    html += `<div class="grid">`;
                    grouped[s].sort((a,b) => {
                        if (a.episode === '?') return 1;
                        if (b.episode === '?') return -1;
                        return parseInt(a.episode) - parseInt(b.episode);
                    }).forEach(f => html += f.html);
                    html += `</div></div>`;
                });
            }
        } else {
            html += `<div class="grid">`;
            resolvedFiles.forEach(f => html += f.html);
            html += `</div>`;
        }

        html += `</div>`;

        // Show the pager/per-page controls whenever the folder is big enough to matter,
        // even if "All" is currently selected (so the user can switch back).
        const showPerPage = isFlat && files.length > PER_PAGE_OPTIONS[0];
        if (showPerPage) {
            const perPageQS = perPageParam ? `&perpage=${encodeURIComponent(perPageParam)}` : '';
            const pageUrl = (p) => `/?dir=${encodeURIComponent(cleanDir)}&page=${p}${perPageQS}`;
            let pagesHtml = '';
            if (isPaginated) {
                // Build a compact page list with ellipses: 1 … n-1 [n] n+1 … last
                const pageNums = [];
                const pushNum = (n) => { if (n >= 1 && n <= totalPages && !pageNums.includes(n)) pageNums.push(n); };
                pushNum(1);
                for (let p = currentPage - 1; p <= currentPage + 1; p++) pushNum(p);
                pushNum(totalPages);
                pageNums.sort((a, b) => a - b);

                let prev = 0;
                for (const n of pageNums) {
                    if (n - prev > 1) pagesHtml += `<span class="page-ellipsis">&hellip;</span>`;
                    pagesHtml += `<a href="${pageUrl(n)}" class="page-btn${n === currentPage ? ' page-current' : ''}">${n}</a>`;
                    prev = n;
                }
                pagesHtml = `<a href="${pageUrl(Math.max(1, currentPage - 1))}" class="page-btn page-nav${currentPage === 1 ? ' page-disabled' : ''}" title="Previous page (&lt;)">&lsaquo; Prev</a>
                    ${pagesHtml}
                    <a href="${pageUrl(Math.min(totalPages, currentPage + 1))}" class="page-btn page-nav${currentPage === totalPages ? ' page-disabled' : ''}" title="Next page (&gt;)">Next &rsaquo;</a>`;
            }

            const perPageValue = perPageAll ? 'all' : String(pageSize);
            const perPageOpts = [...PER_PAGE_OPTIONS.map(String), 'all'].map(v =>
                `<option value="${v}"${v === perPageValue ? ' selected' : ''}>${v === 'all' ? 'All' : v}</option>`).join('');

            html += `<div class="pagination" id="pagination">
                ${pagesHtml}
                <span class="perpage-wrap">
                    <label for="perpage-select">Per page</label>
                    <select id="perpage-select" class="scrape-select" onchange="setPerPage(this.value)">${perPageOpts}</select>
                </span>
            </div>`;
        }

        html += `</div>
            <div class="hotkey-footer">
                ${isPaginated ? `<span><b>&lt; &gt;</b> Page</span>` : ''}
                <span><b>S</b> Search</span>
                <span><b>&uarr;&darr;</b> Navigate</span>
                <span><b>Enter</b> Open</span>
                <span><b>&larr;</b> Back</span>
                <span><b>Esc</b> Home</span>
                <span><b>Space</b> Info</span>
                <span><b>O</b> Sort</span>
                <span><b>Shift+O</b> Sort Dir</span>
                <span><b>E</b> Edit Title</span>
                <span><b>M</b> Move</span>
                <span><b>D</b> Download</span>
                <span><b>U</b> Upload</span>
                <span><b>C</b> New Folder</span>
                <span><b>L</b> Scan Library</span>
                <span><b>R</b> Refresh</span>
                <span><b>Del</b> Delete</span>
            </div>
            <script>
                window.addEventListener('load', () => {
                    const splash = document.getElementById('splash');
                    if (splash && splash.style.display !== 'none') {
                        sessionStorage.setItem('vibe_splash_seen', 'true');
                        setTimeout(() => {
                            splash.style.opacity = '0';
                            setTimeout(() => splash.style.display = 'none', 400);
                        }, 2000);
                    }
                });

                const currentDir = "${cleanDir}";
                const pageInfo = { paginated: ${isPaginated}, page: ${currentPage}, total: ${totalPages}, perpage: ${JSON.stringify(perPageParam || '')} };
                function perPageQS() { return pageInfo.perpage ? '&perpage=' + encodeURIComponent(pageInfo.perpage) : ''; }
                function gotoPage(p) {
                    if (!pageInfo.paginated) return;
                    if (p < 1 || p > pageInfo.total || p === pageInfo.page) return;
                    window.location.href = '/?dir=' + encodeURIComponent(currentDir) + '&page=' + p + perPageQS();
                }
                function setPerPage(val) {
                    // Remember this folder's choice; navigate to page 1 with the new size.
                    localStorage.setItem('vibe_perpage_' + currentDir, val);
                    window.location.href = '/?dir=' + encodeURIComponent(currentDir) + '&perpage=' + encodeURIComponent(val);
                }
                const searchInput = document.getElementById('search-input');
                const overlay = document.getElementById('modal-overlay');
                const toast = document.getElementById('toast');
                let cards = [];
                let currentIndex = -1;

                const placeholderSVG = '${getPlaceholderSVG().replace(/'/g, "\\'")}';
                const savedQuality = '${globalQuality}';
                document.getElementById('quality-select').value = savedQuality;

                const savedTheme = '${globalTheme}';
                document.getElementById('theme-select').value = savedTheme;

                function showToast(msg, isErr = false) {
                    toast.innerText = msg;
                    toast.style.background = isErr ? '#ef4444' : '#10b981';
                    toast.style.transform = 'translateY(0)';
                    toast.style.opacity = '1';
                    setTimeout(() => { toast.style.transform = 'translateY(-50px)'; toast.style.opacity = '0'; }, 3000);
                }

                function formatTime(sec) {
                    const h = Math.floor(sec / 3600);
                    const m = Math.floor((sec % 3600) / 60);
                    const s = Math.floor(sec % 60).toString().padStart(2,'0');
                    return h > 0 ? h + ":" + m.toString().padStart(2,'0') + ":" + s : m + ":" + s;
                }

                const dirType = "${dirInfo.type}";

                // Sort modes per directory type
                const sortModesByType = {
                    movies: ['added', 'release', 'name'],
                    'anime-movies': ['added', 'release', 'name'],
                    shows: ['name'],
                    anime: ['name'],
                    files: ['added', 'name']
                };
                const sortModes = sortModesByType[dirType] || sortModesByType.files;
                const sortLabels = { name: 'Name', added: 'Added', release: 'Release' };

                let currentSort = localStorage.getItem('vibe_sort_' + dirType) || sortModes[0];
                if (!sortModes.includes(currentSort)) currentSort = sortModes[0];
                let sortAsc = localStorage.getItem('vibe_sort_asc_' + dirType) !== 'false';
                // Default descending for date sorts
                if (localStorage.getItem('vibe_sort_asc_' + dirType) === null) {
                    sortAsc = currentSort === 'name';
                }

                function updateSortBadge() {
                    document.getElementById('sort-badge').textContent = sortLabels[currentSort];
                    document.getElementById('sort-dir').innerHTML = sortAsc ? '&#9650;' : '&#9660;';
                }
                updateSortBadge();

                function cycleSort() {
                    const idx = sortModes.indexOf(currentSort);
                    const nextSort = sortModes[(idx + 1) % sortModes.length];
                    if (nextSort === currentSort) {
                        // Single mode - just toggle direction
                        sortAsc = !sortAsc;
                    } else {
                        currentSort = nextSort;
                        // Default direction: asc for name, desc for dates
                        sortAsc = currentSort === 'name';
                    }
                    localStorage.setItem('vibe_sort_' + dirType, currentSort);
                    localStorage.setItem('vibe_sort_asc_' + dirType, sortAsc);
                    updateSortBadge();
                    applySorting();
                }

                function toggleSortDir() {
                    sortAsc = !sortAsc;
                    localStorage.setItem('vibe_sort_asc_' + dirType, sortAsc);
                    updateSortBadge();
                    applySorting();
                }

                function applySorting() {
                    // Remember selected item
                    const selectedId = currentIndex >= 0 && cards[currentIndex] ? cards[currentIndex].dataset.id : null;

                    const dir = sortAsc ? 1 : -1;

                    // Sort each .grid container's sortable items independently
                    document.querySelectorAll('#media-grid .grid').forEach(grid => {
                        const items = Array.from(grid.querySelectorAll('.sortable-item'));
                        if (items.length === 0) return;

                        const attr = 'data-sort-' + currentSort;
                        items.sort((a, b) => {
                            const aVal = a.getAttribute(attr);
                            const bVal = b.getAttribute(attr);

                            if (currentSort === 'name') {
                                return dir * aVal.localeCompare(bVal);
                            }
                            // Items without the field go to the end, sorted by name
                            if (!aVal && !bVal) return a.getAttribute('data-sort-name').localeCompare(b.getAttribute('data-sort-name'));
                            if (!aVal) return 1;
                            if (!bVal) return -1;

                            if (currentSort === 'added') {
                                return dir * (parseFloat(aVal) - parseFloat(bVal));
                            }
                            // release: ISO date string comparison
                            return dir * aVal.localeCompare(bVal);
                        });

                        items.forEach(item => grid.appendChild(item));
                    });

                    // Update sort-display spans
                    const displayAttr = currentSort !== 'name' ? 'data-sort-' + currentSort + '-display' : '';
                    const displayLabel = { added: 'Date added', release: 'Released' }[currentSort] || '';
                    document.querySelectorAll('.sort-display').forEach(span => {
                        if (!displayAttr) { span.innerHTML = ''; return; }
                        const val = span.closest('.sortable-item')?.getAttribute(displayAttr);
                        span.innerHTML = val ? ' &bull; ' + displayLabel + ' ' + val : '';
                    });

                    cards = Array.from(document.querySelectorAll('.nav-item'));

                    // Restore selection to same item
                    if (selectedId) {
                        const newIdx = cards.findIndex(c => c.dataset.id === selectedId);
                        currentIndex = newIdx >= 0 ? newIdx : -1;
                    }
                }

                // Apply initial sort
                applySorting();

                function getVisibleCards() {
                    return cards.filter(c => c.offsetParent !== null && c.style.display !== 'none');
                }

                async function refreshUI() {
                    // Populate Continue Watching dashboard
                    const dashWatched = document.getElementById('dash-watched');
                    const watchedIds = new Set();
                    if (dashWatched) {
                        try {
                            let history = JSON.parse(localStorage.getItem('watch_history') || '[]').slice(0, 10);
                            if (history.length > 0) {
                                const checkRes = await fetch('/api/files/exists', {
                                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ ids: history.map(h => h.id) })
                                });
                                const validIds = new Set(await checkRes.json());
                                history = history.filter(h => validIds.has(h.id));
                                // Clean up localStorage
                                const fullHistory = JSON.parse(localStorage.getItem('watch_history') || '[]');
                                const cleaned = fullHistory.filter(h => validIds.has(h.id));
                                if (cleaned.length !== fullHistory.length) localStorage.setItem('watch_history', JSON.stringify(cleaned));
                                history = history.slice(0, 3);
                            }
                            if (history.length > 0) {
                                document.getElementById('dash-watched-section').style.display = '';
                                dashWatched.innerHTML = history.map(h => {
                                    watchedIds.add(h.id);
                                    const resumeTime = localStorage.getItem('resume_' + h.id);
                                    const sub = resumeTime && parseFloat(resumeTime) > 10 ? '@ ' + formatTime(resumeTime) : '';
                                    const action = sub ? '?action=resume' : '';
                                    const thumb = '<img src="/meta/' + h.id + '.png" class="dash-thumb" loading="lazy" data-placeholder="1">';
                                    return '<a href="/player/' + h.id + action + '" class="dash-card nav-item" data-id="watched-' + h.id + '">'
                                        + thumb
                                        + '<div class="dash-info"><h4>' + h.title + '</h4>'
                                        + (sub ? '<div class="dash-sub">' + sub + '</div>' : '')
                                        + '</div></a>';
                                }).join('');
                            }
                        } catch(e) {}
                        // Replace broken poster images with placeholder
                        dashWatched.querySelectorAll('img[data-placeholder]').forEach(img => {
                            img.onerror = function() {
                                const div = document.createElement('div');
                                div.className = 'dash-thumb';
                                div.style.cssText = 'display:flex;align-items:center;justify-content:center;color:var(--muted)';
                                div.innerHTML = placeholderSVG;
                                this.replaceWith(div);
                            };
                        });
                        // Hide duplicates and limit Latest Added to 3 visible
                        let latestShown = 0;
                        document.querySelectorAll('.dash-card[data-id^="latest-"]').forEach(card => {
                            const id = card.dataset.id.replace('latest-', '');
                            if (watchedIds.has(id) || latestShown >= 3) card.style.display = 'none';
                            else latestShown++;
                        });
                        const latestSection = document.getElementById('dash-latest-section');
                        if (latestSection && latestShown === 0) latestSection.style.display = 'none';
                    }

                    cards = Array.from(document.querySelectorAll('.nav-item'));

                    document.querySelectorAll('.dir-item').forEach(item => {
                        const id = item.dataset.id;
                        const lw = localStorage.getItem('last_watched_' + id);
                        const lwEl = document.getElementById('lw-' + id);
                        if (lw && lwEl) lwEl.innerHTML = " &bull; <span style='color:var(--folder); font-weight:bold;'>Watching " + lw + "</span>";
                    });

                    let watchedCount = 0;
                    let totalEpisodes = 0;
                    document.querySelectorAll('.video-item').forEach(item => {
                        const id = item.dataset.id;
                        const savedTime = localStorage.getItem('resume_' + id);
                        const duration = parseFloat(item.dataset.duration) || 0;
                        const btnContainer = document.getElementById('actions-' + id);
                        const resumeInfo = document.getElementById('res-' + id);

                        totalEpisodes++;
                        const isWatched = savedTime && duration > 0 && (duration - parseFloat(savedTime)) <= 30;

                        if (isWatched) {
                            watchedCount++;
                            resumeInfo.innerHTML = " &bull; <span class='watched-badge'>Watched</span>";
                            btnContainer.innerHTML = \`
                                <a href="/player/\${id}?action=restart" class="btn btn-restart primary-action">Rewatch</a>\`;
                        } else if (savedTime && parseFloat(savedTime) > 10) {
                            resumeInfo.innerHTML = " &bull; <span class='resume-badge'>@ " + formatTime(savedTime) + "</span>";
                            btnContainer.innerHTML = \`
                                <a href="/player/\${id}?action=resume" class="btn btn-resume primary-action">⏯ Resume</a>
                                <a href="/player/\${id}?action=restart" class="btn btn-restart">Restart</a>\`;
                        } else {
                            resumeInfo.innerHTML = "";
                            btnContainer.innerHTML = \`<a href="/player/\${id}" class="btn btn-play primary-action">▶ Play</a>\`;
                        }

                        // Update drawer toolbar buttons
                        const watchedBtn = document.getElementById('watched-btn-' + id);
                        const watchedLabel = document.getElementById('watched-label-' + id);
                        const resetBtn = document.getElementById('reset-pos-btn-' + id);
                        if (watchedBtn && watchedLabel) {
                            if (isWatched) {
                                watchedLabel.textContent = 'Unwatched';
                                watchedBtn.style.background = '#10b981';
                            } else {
                                watchedLabel.textContent = 'Watched';
                                watchedBtn.style.background = '';
                            }
                        }
                        if (resetBtn) {
                            resetBtn.style.display = (savedTime && parseFloat(savedTime) > 10 && !isWatched) ? '' : 'none';
                        }
                    });

                    const watchedEl = document.getElementById('show-watched-count');
                    if (watchedEl && totalEpisodes > 0) {
                        watchedEl.innerText = watchedCount + ' / ' + totalEpisodes + ' watched';
                        watchedEl.style.color = watchedCount === totalEpisodes ? '#10b981' : 'var(--muted)';
                    }

                    localStorage.setItem('last_nav_path', currentDir);

                    // Always default to the first dir/file card (skip dashboard items)
                    currentIndex = cards.findIndex(c => c.classList.contains('card'));
                    updateHighlight(false);
                }

                function updateHighlight(scroll = true) {
                    const visible = getVisibleCards();
                    cards.forEach(c => c.classList.remove('highlighted'));

                    if (currentIndex < 0 || !visible.includes(cards[currentIndex])) {
                        if (visible.length > 0) currentIndex = cards.indexOf(visible[0]);
                        else currentIndex = -1;
                    }

                    if (currentIndex !== -1 && cards[currentIndex]) {
                        cards[currentIndex].classList.add('highlighted');
                        if (scroll) cards[currentIndex].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                        localStorage.setItem('last_selected_id', cards[currentIndex].dataset.id);
                    }

                    const delBtn = document.getElementById('delete-btn');
                    const active = cards[currentIndex];
                    const canDelete = active && active.dataset.id !== 'BACK' && !active.classList.contains('tab-item');
                    delBtn.disabled = !canDelete;
                    delBtn.style.opacity = canDelete ? '1' : '0.3';
                    delBtn.style.pointerEvents = canDelete ? 'auto' : 'none';
                }

                window.switchTab = function(seasonId, el) {
                    document.querySelectorAll('.season-content').forEach(c => c.style.display = 'none');
                    document.getElementById('season-container-' + seasonId).style.display = 'block';

                    document.querySelectorAll('.tab-item').forEach(t => t.classList.remove('active-tab'));
                    if (el) el.classList.add('active-tab');
                    else {
                        const activeTab = document.querySelector(\`.tab-item[data-target="\${seasonId}"]\`);
                        if (activeTab) activeTab.classList.add('active-tab');
                    }

                    const visible = getVisibleCards();
                    if (visible.length > 0) currentIndex = cards.indexOf(visible[0]);
                    updateHighlight(false);
                }

                async function updateDirType(val) {
                    await fetch('/api/config/dir?dir=' + encodeURIComponent(currentDir) + '&type=' + val, { method: 'POST' });
                    window.location.reload();
                }

                function updateQuality(val) {
                    fetch('/api/settings/prefs', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ quality: val }) });
                    showToast('Quality saved. Will apply to next stream.');
                }

                function updateTheme(val) {
                    fetch('/api/settings/prefs', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ theme: val }) });
                    document.body.setAttribute('data-theme', val);
                }

                window.triggerLibraryScan = async function() {
                    showToast("Starting full library scan...");
                    await fetch('/api/scan/library', {method: 'POST'});
                    setTimeout(() => showToast("Library scan triggered."), 2000);
                }
                window.triggerFolderScan = async function() {
                    showToast("Scanning current folder...");
                    await fetch('/api/scan/folder', {method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({dir: currentDir})});
                    setTimeout(() => { showToast("Folder scan complete."); window.location.reload(); }, 2000);
                }
                window.clearFolderMeta = async function() {
                    if (!confirm('Clear all scraped metadata and posters in this folder and its subfolders? Video files are not deleted.')) return;
                    closeScanConfirm();
                    showToast("Clearing folder metadata...");
                    try {
                        const res = await fetch('/api/meta/clear-recursive/' + "${Buffer.from(cleanDir).toString('base64url')}", { method: 'POST' });
                        const data = await res.json().catch(() => ({}));
                        if (res.ok) {
                            showToast('Cleared ' + (data.cleared || 0) + ' metadata files');
                            setTimeout(() => window.location.reload(), 700);
                        } else {
                            showToast(data.error || 'Failed to clear metadata', true);
                        }
                    } catch(e) { showToast('Error: ' + e.message, true); }
                }

                window.thumbClick = function(id, time) {
                    window.location.href = '/player/' + id + '?t=' + time;
                };

                function fmtTC(sec) {
                    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
                    var ms = String(m).padStart(2,'0'), ss = String(s).padStart(2,'0');
                    return h > 0 ? h + ':' + ms + ':' + ss : m + ':' + ss;
                }

                window.generateThumbs = async function(id) {
                    const btn = document.getElementById('gen-thumbs-' + id);
                    const strip = document.getElementById('thumbstrip-' + id);
                    btn.disabled = true;
                    btn.style.opacity = '0.5';
                    strip.innerHTML = '<span class="thumb-generating">Generating thumbnails...</span>';
                    try {
                        const res = await fetch('/api/thumbnails/' + id, { method: 'POST' });
                        const data = await res.json();
                        if (!res.ok) { showToast(data.error || 'Failed', true); strip.innerHTML = ''; return; }
                        showToast('Generated ' + data.generated + ' thumbnails');
                        // Reload thumbs
                        const listRes = await fetch('/api/thumbnails/' + id);
                        const listData = await listRes.json();
                        const ts = Date.now();
                        const times = listData.times || {};
                        strip.innerHTML = listData.thumbs.map(function(src) {
                            const num = src.split('thumb_')[1].split('.')[0];
                            const t = times[num];
                            const tc = t != null ? fmtTC(t) : '';
                            return '<div class="thumb-wrap" onclick="thumbClick(\\''+id+'\\',' + (t||0) + ')" oncontextmenu="event.preventDefault();setThumb(\\''+id+'\\',\\''+num+'\\',this.querySelector(\\'img\\'))">' +
                                '<img src="' + src + '?' + ts + '" title="' + (tc ? tc + ' (right-click to set poster)' : 'Click to play') + '">' +
                                (tc ? '<span class="thumb-tc">' + tc + '</span>' : '') +
                                '</div>';
                        }).join('');
                    } catch(e) { showToast('Error: ' + e.message, true); strip.innerHTML = ''; }
                    btn.disabled = false;
                    btn.style.opacity = '';
                }

                // --- Enhance / Upscale ---
                window.startEnhance = async function(id, mode) {
                    if (mode === 'upscale') {
                        const choice = await showUpscaleChoice();
                        if (!choice) return;
                        const endpoint = choice.location === 'remote' ? '/api/enhance/remote/' : '/api/enhance/upscale/';
                        const modelLabel = choice.modelLabel || choice.model;
                        const label = (choice.location === 'remote' ? 'Remote' : 'Local') + ' AI ' + (choice.keepSize ? 'Enhance' : 'Upscale 2x') + ' (' + modelLabel + ')';
                        if (!confirm(label + '\\n\\nA new ' + (choice.keepSize ? 'enhanced' : 'upscaled') + ' copy will be created.')) return;
                        try {
                            const res = await fetch(endpoint + id, {
                                method: 'POST', headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ scale: 2, model: choice.model, keepSize: choice.keepSize })
                            });
                            const data = await res.json();
                            if (!res.ok) { showToast(data.error || 'Failed to start', true); return; }
                            showToast(label + ' started');
                            pollEnhanceJobs();
                        } catch(e) { showToast('Error: ' + e.message, true); }
                    } else {
                        if (!confirm('FFmpeg Enhance this video? A new enhanced copy will be created.')) return;
                        try {
                            const res = await fetch('/api/enhance/ffmpeg/' + id, {
                                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
                            });
                            const data = await res.json();
                            if (!res.ok) { showToast(data.error || 'Failed to start', true); return; }
                            showToast('FFmpeg Enhance started');
                            pollEnhanceJobs();
                        } catch(e) { showToast('Error: ' + e.message, true); }
                    }
                }

                function showUpscaleChoice() {
                    return new Promise(async (resolve) => {
                        const div = document.createElement('div');
                        div.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.7);z-index:999;display:flex;align-items:center;justify-content:center;';
                        div.innerHTML = '<div style="background:var(--card);border-radius:12px;padding:24px;border:1px solid var(--border);min-width:380px;max-width:480px;">'
                            + '<h3 style="margin-top:0;text-align:center;">AI Upscale</h3>'
                            + '<div id="upc-loading" style="text-align:center;color:var(--muted);padding:20px;">Loading models...</div>'
                            + '<div id="upc-content" style="display:none;">'
                            + '<p style="color:var(--muted);font-size:0.8rem;margin-bottom:6px;">Model:</p>'
                            + '<div id="upc-models" style="max-height:200px;overflow-y:auto;margin-bottom:12px;"></div>'
                            + '<p style="color:var(--muted);font-size:0.8rem;margin-bottom:6px;">Output size:</p>'
                            + '<div style="display:flex;gap:8px;margin-bottom:12px;">'
                            + '<button id="upc-size-same" class="btn" style="flex:1;background:var(--accent);color:white;font-size:0.82rem;">Same Size (AI cleanup)</button>'
                            + '<button id="upc-size-2x" class="btn" style="flex:1;background:var(--border);color:var(--text);font-size:0.82rem;">2x Resolution</button>'
                            + '</div>'
                            + '<div style="display:flex;gap:8px;">'
                            + '<button id="upc-remote" class="btn" style="flex:1;background:#10b981;color:white;">Remote GPU</button>'
                            + '<button id="upc-cancel" class="btn" style="background:var(--border);color:var(--text);padding:8px 16px;">Cancel</button>'
                            + '</div>'
                            + '</div></div>';
                        document.body.appendChild(div);

                        let keepSize = true;
                        let selectedModel = null;
                        let selectedModelLabel = null;

                        // Fetch available models from remote
                        let models = [];
                        let remoteConnected = false;
                        try {
                            const capRes = await fetch('/api/enhance/capabilities');
                            const caps = await capRes.json();
                            models = caps.remoteModels || [];
                            remoteConnected = caps.remoteConnected || false;
                        } catch(e) {}

                        div.querySelector('#upc-loading').style.display = 'none';
                        div.querySelector('#upc-content').style.display = 'block';

                        const modelsDiv = div.querySelector('#upc-models');
                        if (models.length === 0) {
                            modelsDiv.innerHTML = '<div style="color:var(--muted);font-size:0.8rem;padding:8px;text-align:center;">'
                                + (remoteConnected ? 'No models found in weights/ directory' : 'Remote upscaler not connected') + '</div>';
                        } else {
                            selectedModel = models[0].name;
                            selectedModelLabel = models[0].label;
                            modelsDiv.innerHTML = models.map((m, i) =>
                                '<div class="upc-model-opt" data-name="' + m.name + '" data-label="' + m.label + '" style="padding:8px 10px;border:1px solid ' + (i === 0 ? 'var(--accent)' : 'var(--border)') + ';border-radius:6px;margin-bottom:4px;cursor:pointer;' + (i === 0 ? 'background:rgba(99,102,241,0.1);' : '') + '">'
                                + '<div style="font-size:0.85rem;font-weight:500;">' + m.label + '</div>'
                                + (m.desc ? '<div style="font-size:0.72rem;color:var(--muted);">' + m.desc + ' (' + m.sizeMB + 'MB)</div>' : '')
                                + '</div>'
                            ).join('');
                            modelsDiv.querySelectorAll('.upc-model-opt').forEach(opt => {
                                opt.onclick = () => {
                                    selectedModel = opt.dataset.name;
                                    selectedModelLabel = opt.dataset.label;
                                    modelsDiv.querySelectorAll('.upc-model-opt').forEach(o => { o.style.border = '1px solid var(--border)'; o.style.background = ''; });
                                    opt.style.border = '1px solid var(--accent)';
                                    opt.style.background = 'rgba(99,102,241,0.1)';
                                };
                            });
                        }

                        const sameBtn = div.querySelector('#upc-size-same');
                        const x2Btn = div.querySelector('#upc-size-2x');
                        sameBtn.onclick = () => { keepSize = true; sameBtn.style.background = 'var(--accent)'; sameBtn.style.color = 'white'; x2Btn.style.background = 'var(--border)'; x2Btn.style.color = 'var(--text)'; };
                        x2Btn.onclick = () => { keepSize = false; x2Btn.style.background = 'var(--accent)'; x2Btn.style.color = 'white'; sameBtn.style.background = 'var(--border)'; sameBtn.style.color = 'var(--text)'; };

                        const remoteBtn = div.querySelector('#upc-remote');
                        if (!remoteConnected || models.length === 0) {
                            remoteBtn.disabled = true;
                            remoteBtn.style.opacity = '0.4';
                            remoteBtn.title = remoteConnected ? 'No models available' : 'Remote upscaler not connected';
                        }
                        remoteBtn.onclick = () => { if (!selectedModel) { showToast('Select a model first', true); return; } div.remove(); resolve({ location: 'remote', keepSize, model: selectedModel, modelLabel: selectedModelLabel }); };
                        div.querySelector('#upc-cancel').onclick = () => { div.remove(); resolve(null); };
                        div.onclick = (e) => { if (e.target === div) { div.remove(); resolve(null); } };
                    });
                }

                let enhancePollTimer = null;
                function pollEnhanceJobs() {
                    if (enhancePollTimer) return; // already polling
                    const statusBar = document.getElementById('enhance-status');
                    statusBar.style.display = 'block';
                    enhancePollTimer = setInterval(async () => {
                        try {
                            const res = await fetch('/api/enhance/status');
                            const jobs = await res.json();
                            const ids = Object.keys(jobs);
                            if (ids.length === 0) {
                                statusBar.style.display = 'none';
                                statusBar.innerHTML = '';
                                clearInterval(enhancePollTimer);
                                enhancePollTimer = null;
                                return;
                            }
                            statusBar.innerHTML = ids.map(id => {
                                const j = jobs[id];
                                const canCancel = ['starting','extracting','upscaling','encoding','uploading','processing','downloading'].includes(j.status);
                                return '<div style="display:flex; align-items:center; gap:8px; padding:6px 0; border-bottom:1px solid var(--border);">'
                                    + '<span style="flex:1; font-size:0.8rem;">' + j.name + ' <span style="color:var(--muted);">(' + (j.type === 'remote-upscale' ? 'Remote AI Upscale' : j.type === 'upscale' ? 'AI Upscale' : 'Enhance') + ')</span></span>'
                                    + '<span style="font-size:0.75rem; color:var(--muted);">' + (j.detail || j.status) + '</span>'
                                    + '<div style="width:100px; height:6px; background:var(--bg); border-radius:3px; overflow:hidden;"><div style="height:100%; width:' + j.progress + '%; background:' + (j.status === 'error' ? '#ef4444' : j.status === 'complete' ? '#10b981' : 'var(--accent)') + '; transition:width 0.3s;"></div></div>'
                                    + (canCancel ? '<button onclick="cancelEnhance(\\'' + id + '\\')" style="background:none; border:1px solid var(--border); color:var(--muted); border-radius:4px; padding:2px 6px; font-size:0.7rem; cursor:pointer;">Cancel</button>' : '')
                                    + (j.status === 'complete' ? '<span style="color:#10b981; font-size:0.75rem;">Done</span>' : '')
                                    + (j.error ? '<span style="color:#ef4444; font-size:0.75rem;">' + j.error + '</span>' : '')
                                    + '</div>';
                            }).join('');
                            // Auto-reload if any job just completed — stop polling first
                            if (ids.some(id => jobs[id].status === 'complete' && jobs[id].progress === 100)) {
                                clearInterval(enhancePollTimer);
                                enhancePollTimer = null;
                                setTimeout(() => window.location.reload(), 2000);
                                return;
                            }
                            // Stop polling if all jobs are done (error/complete)
                            if (ids.every(id => ['complete','error','cancelled'].includes(jobs[id].status))) {
                                clearInterval(enhancePollTimer);
                                enhancePollTimer = null;
                                setTimeout(() => { statusBar.style.display = 'none'; statusBar.innerHTML = ''; }, 5000);
                                return;
                            }
                        } catch(e) {}
                    }, 2000);
                }

                window.cancelEnhance = async function(jobId) {
                    await fetch('/api/enhance/cancel/' + jobId, { method: 'POST' });
                };

                // Check for active jobs on page load
                (async () => {
                    try {
                        const res = await fetch('/api/enhance/status');
                        const jobs = await res.json();
                        if (Object.keys(jobs).length > 0) pollEnhanceJobs();
                    } catch(e) {}
                })();

                let pendingThumb = null;
                window.setThumb = function(id, num, imgEl) {
                    const strip = document.getElementById('thumbstrip-' + id);
                    if (strip.dataset.hasPoster === 'true') {
                        pendingThumb = { id, num, imgEl, strip };
                        document.getElementById('thumb-confirm-preview').src = imgEl.src;
                        document.getElementById('thumb-confirm-overlay').style.display = 'flex';
                        return;
                    }
                    doSetThumb(id, num, imgEl, strip);
                }
                window.closeThumbConfirm = function() {
                    document.getElementById('thumb-confirm-overlay').style.display = 'none';
                    pendingThumb = null;
                }
                window.confirmThumbSet = function() {
                    document.getElementById('thumb-confirm-overlay').style.display = 'none';
                    if (pendingThumb) {
                        doSetThumb(pendingThumb.id, pendingThumb.num, pendingThumb.imgEl, pendingThumb.strip);
                        pendingThumb = null;
                    }
                }
                async function doSetThumb(id, num, imgEl, strip) {
                    try {
                        const res = await fetch('/api/thumbnails/' + id + '/set/' + num, { method: 'POST' });
                        if (res.ok) {
                            showToast('Poster updated');
                            strip.dataset.hasPoster = 'false';
                            const cardThumb = document.querySelector('.video-item[data-id="' + id + '"] .poster-thumb');
                            if (cardThumb) cardThumb.src = '/meta/' + id + '.png?' + Date.now();
                            strip.querySelectorAll('img').forEach(i => i.classList.remove('thumb-active'));
                            if (imgEl) imgEl.classList.add('thumb-active');
                        } else {
                            const data = await res.json();
                            showToast(data.error || 'Failed to set poster', true);
                        }
                    } catch(e) { showToast('Error: ' + e.message, true); }
                }

                window.toggleWatched = function(id, duration) {
                    const savedTime = localStorage.getItem('resume_' + id);
                    const isWatched = savedTime && duration > 0 && (duration - parseFloat(savedTime)) <= 30;
                    if (isWatched) {
                        localStorage.removeItem('resume_' + id);
                    } else {
                        localStorage.setItem('resume_' + id, String(duration));
                    }
                    refreshUI();
                }

                window.resetPosition = function(id) {
                    localStorage.removeItem('resume_' + id);
                    refreshUI();
                }

                // --- Actor tagging ---
                let allActors = ${JSON.stringify(actorsData.actors)};
                let tagTargetId = null;
                let actorAutoIdx = -1;

                function openTagActor(fileId) {
                    tagTargetId = fileId;
                    const overlay = document.getElementById('actor-tag-overlay');
                    overlay.style.display = 'flex';
                    const input = document.getElementById('actor-tag-input');
                    input.value = '';
                    input.focus();
                    actorAutoIdx = -1;
                    renderActorAutocomplete('');
                }

                function closeTagActor() {
                    document.getElementById('actor-tag-overlay').style.display = 'none';
                    tagTargetId = null;
                }

                function renderActorAutocomplete(term) {
                    const container = document.getElementById('actor-autocomplete');
                    const lc = term.toLowerCase();
                    const matches = Object.entries(allActors)
                        .filter(([, a]) => !lc || a.name.toLowerCase().includes(lc))
                        .slice(0, 15);
                    container.innerHTML = matches.map(([id, a], i) =>
                        '<div class="actor-autocomplete-item' + (i === actorAutoIdx ? ' selected' : '') + '" data-id="' + id + '" onclick="selectActorTag(\\'' + id + '\\')">' + a.name + '</div>'
                    ).join('');
                    if (lc && !matches.some(([, a]) => a.name.toLowerCase() === lc)) {
                        container.innerHTML += '<div class="actor-autocomplete-item" style="color:var(--accent); font-style:italic;" onclick="confirmTagActor()">+ Add &quot;' + term.replace(/"/g, '&amp;quot;') + '&quot;</div>';
                    }
                }

                document.getElementById('actor-tag-input').addEventListener('input', function() {
                    actorAutoIdx = -1;
                    renderActorAutocomplete(this.value);
                });

                document.getElementById('actor-tag-input').addEventListener('keydown', function(e) {
                    const items = document.querySelectorAll('#actor-autocomplete .actor-autocomplete-item');
                    if (e.key === 'ArrowDown') { e.preventDefault(); actorAutoIdx = Math.min(actorAutoIdx + 1, items.length - 1); renderActorAutocomplete(this.value); }
                    else if (e.key === 'ArrowUp') { e.preventDefault(); actorAutoIdx = Math.max(actorAutoIdx - 1, -1); renderActorAutocomplete(this.value); }
                    else if (e.key === 'Enter') {
                        e.preventDefault();
                        if (actorAutoIdx >= 0 && items[actorAutoIdx]?.dataset.id) {
                            selectActorTag(items[actorAutoIdx].dataset.id);
                        } else {
                            confirmTagActor();
                        }
                    }
                    else if (e.key === 'Escape') { closeTagActor(); }
                });

                window.selectActorTag = async function(actorId) {
                    if (!tagTargetId) return;
                    try {
                        const res = await fetch('/api/actors/tag/' + tagTargetId, {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ actorId })
                        });
                        const data = await res.json();
                        if (res.ok) {
                            addCastTagToUI(tagTargetId, data.actorId, data.actorName);
                            closeTagActor();
                        }
                    } catch(e) { showToast('Error: ' + e.message, true); }
                }

                async function confirmTagActor() {
                    const name = document.getElementById('actor-tag-input').value.trim();
                    if (!name || !tagTargetId) return;
                    try {
                        const res = await fetch('/api/actors/tag/' + tagTargetId, {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ actorName: name })
                        });
                        const data = await res.json();
                        if (res.ok) {
                            if (!allActors[data.actorId]) allActors[data.actorId] = { name: data.actorName };
                            addCastTagToUI(tagTargetId, data.actorId, data.actorName);
                            closeTagActor();
                        }
                    } catch(e) { showToast('Error: ' + e.message, true); }
                }

                function addCastTagToUI(fileId, actorId, actorName) {
                    const container = document.getElementById('cast-tags-' + fileId);
                    if (!container) return;
                    if (container.querySelector('[data-actor-id="' + actorId + '"]')) return;
                    const tag = document.createElement('span');
                    tag.className = 'cast-tag';
                    tag.dataset.actorId = actorId;
                    tag.innerHTML = actorName + ' <span class="cast-remove" onclick="event.stopPropagation(); untagActor(\\'' + fileId + '\\',\\'' + actorId + '\\',this.parentElement)">&times;</span>';
                    container.appendChild(tag);
                }

                window.untagActor = async function(fileId, actorId, tagEl) {
                    try {
                        await fetch('/api/actors/tag/' + fileId + '/' + actorId, { method: 'DELETE' });
                        if (tagEl) tagEl.remove();
                    } catch(e) { showToast('Error: ' + e.message, true); }
                }

                // --- Actor search ---
                let actorSearchAutoIdx = -1;

                function openActorSearch() {
                    const overlay = document.getElementById('actor-search-overlay');
                    overlay.style.display = 'flex';
                    const input = document.getElementById('actor-search-input');
                    input.value = '';
                    input.focus();
                    actorSearchAutoIdx = -1;
                    document.getElementById('actor-search-results').innerHTML = '';
                    renderActorSearchAutocomplete('');
                }

                function closeActorSearch() {
                    document.getElementById('actor-search-overlay').style.display = 'none';
                }

                function renderActorSearchAutocomplete(term) {
                    const container = document.getElementById('actor-search-autocomplete');
                    const lc = term.toLowerCase();
                    if (!lc) { container.innerHTML = ''; return; }
                    const matches = Object.entries(allActors)
                        .filter(([, a]) => a.name.toLowerCase().includes(lc))
                        .slice(0, 15);
                    container.innerHTML = matches.map(([id, a], i) =>
                        '<div class="actor-autocomplete-item' + (i === actorSearchAutoIdx ? ' selected' : '') + '" data-id="' + id + '" onclick="doActorSearch(\\'' + id + '\\')">' + a.name + '</div>'
                    ).join('');
                }

                document.getElementById('actor-search-input').addEventListener('input', function() {
                    actorSearchAutoIdx = -1;
                    renderActorSearchAutocomplete(this.value);
                });

                document.getElementById('actor-search-input').addEventListener('keydown', function(e) {
                    const items = document.querySelectorAll('#actor-search-autocomplete .actor-autocomplete-item');
                    if (e.key === 'ArrowDown') { e.preventDefault(); actorSearchAutoIdx = Math.min(actorSearchAutoIdx + 1, items.length - 1); renderActorSearchAutocomplete(this.value); }
                    else if (e.key === 'ArrowUp') { e.preventDefault(); actorSearchAutoIdx = Math.max(actorSearchAutoIdx - 1, -1); renderActorSearchAutocomplete(this.value); }
                    else if (e.key === 'Enter') {
                        e.preventDefault();
                        if (actorSearchAutoIdx >= 0 && items[actorSearchAutoIdx]?.dataset.id) {
                            doActorSearch(items[actorSearchAutoIdx].dataset.id);
                        }
                    }
                    else if (e.key === 'Escape') { closeActorSearch(); }
                });

                window.doActorSearch = async function(actorId) {
                    const scope = document.getElementById('actor-search-scope').value;
                    const dir = '${cleanDir || ''}';
                    const resultsDiv = document.getElementById('actor-search-results');
                    resultsDiv.innerHTML = '<p style="color:var(--muted); font-size:0.85rem;">Searching...</p>';
                    document.getElementById('actor-search-autocomplete').innerHTML = '';
                    try {
                        const res = await fetch('/api/actors/search/' + actorId + '?scope=' + scope + '&dir=' + encodeURIComponent(dir));
                        const matches = await res.json();
                        const actorName = allActors[actorId]?.name || 'Unknown';
                        if (matches.length === 0) {
                            resultsDiv.innerHTML = '<p style="color:var(--muted); font-size:0.85rem;">No videos found for ' + actorName + '</p>';
                            return;
                        }
                        resultsDiv.innerHTML = '<p style="color:var(--muted); font-size:0.8rem; margin:0 0 8px;">' + matches.length + ' video(s) with ' + actorName + ':</p>' +
                            matches.map(m =>
                                '<a href="/player/' + m.id + '" style="display:block; padding:6px 8px; border-radius:4px; color:var(--text); text-decoration:none; font-size:0.85rem; border-bottom:1px solid var(--border);" onmouseover="this.style.background=\\'var(--bg)\\'" onmouseout="this.style.background=\\'\\'"><b>' + m.title + '</b><br><span style="color:var(--muted); font-size:0.75rem;">' + m.path + '</span></a>'
                            ).join('');
                    } catch(e) { resultsDiv.innerHTML = '<p style="color:#ef4444;">Error: ' + e.message + '</p>'; }
                }

                window.searchByActor = function(actorId) {
                    const overlay = document.getElementById('actor-search-overlay');
                    overlay.style.display = 'flex';
                    const input = document.getElementById('actor-search-input');
                    const name = allActors[actorId]?.name || '';
                    input.value = name;
                    input.focus();
                    actorSearchAutoIdx = -1;
                    document.getElementById('actor-search-results').innerHTML = '';
                    // Auto-trigger search immediately
                    doActorSearch(actorId);
                }

                function confirmLibraryScan() {
                    document.getElementById('scan-overlay').style.display = 'flex';
                }
                function closeScanConfirm() {
                    document.getElementById('scan-overlay').style.display = 'none';
                }

                const searchClearBtn = document.getElementById('search-clear');
                function clearSearch() {
                    searchInput.value = '';
                    searchInput.dispatchEvent(new Event('input'));
                    searchInput.focus();
                }
                function clearWatchHistory() {
                    localStorage.removeItem('watch_history');
                    const section = document.getElementById('dash-watched');
                    if (section) {
                        section.closest('.dashboard-section').style.display = 'none';
                    }
                }
                function clearLatestAdded() {
                    const section = document.getElementById('dash-latest-section');
                    if (section) section.style.display = 'none';
                }
                function clearAllData() {
                    if (!confirm('Clear all saved data? This removes watch history, resume positions, theme, and quality preferences.')) return;
                    localStorage.clear();
                    showToast('All saved data cleared.');
                    setTimeout(() => window.location.reload(), 500);
                }
                searchInput.addEventListener('input', (e) => {
                    const term = e.target.value.toLowerCase();
                    searchClearBtn.style.display = term ? 'block' : 'none';
                    cards.forEach(c => {
                        if (c.dataset.id === 'BACK' || c.classList.contains('tab-item')) return;
                        const targetText = c.querySelector('.search-target').innerText.toLowerCase();
                        c.style.display = targetText.includes(term) ? '' : 'none';
                    });
                    currentIndex = 0;
                    updateHighlight(true);
                });

                document.addEventListener('keydown', async (e) => {
                    if (overlay.style.display === 'flex') {
                        if (e.key === 'Escape') closeDelete();
                        if (e.key === 'Enter') confirmDelete();
                        return;
                    }

                    if (document.getElementById('mkdir-overlay').style.display === 'flex') {
                        return;
                    }

                    if (document.getElementById('move-overlay').style.display === 'flex') {
                        return;
                    }

                    if (document.getElementById('scan-overlay').style.display === 'flex') {
                        if (e.key === 'Escape') closeScanConfirm();
                        if (e.key === 'Enter') { closeScanConfirm(); triggerLibraryScan(); }
                        return;
                    }

                    if (document.getElementById('thumb-confirm-overlay').style.display === 'flex') {
                        if (e.key === 'Escape') closeThumbConfirm();
                        if (e.key === 'Enter') confirmThumbSet();
                        return;
                    }

                    if (document.getElementById('edit-title-overlay').style.display === 'flex') {
                        return;
                    }

                    if (document.getElementById('batch-rename-overlay').style.display === 'flex') {
                        if (e.key === 'Escape') closeBatchRename();
                        return;
                    }

                    if (document.getElementById('actor-tag-overlay').style.display === 'flex') {
                        return;
                    }

                    if (document.getElementById('actor-search-overlay').style.display === 'flex') {
                        if (e.key === 'Escape') closeActorSearch();
                        return;
                    }

                    if (thumbPreviewOpen) {
                        e.preventDefault();
                        closeThumbPreview();
                        return;
                    }

                    if (document.getElementById('download-overlay').style.display === 'flex') {
                        if (e.key === 'Escape') { closeDownloadModal(); return; }

                        if (e.key.toLowerCase() === 'o' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'SELECT') {
                            e.preventDefault();
                            if (e.shiftKey) toggleDlSortDir();
                            else cycleDlSort();
                            return;
                        }

                        if (e.key === ' ' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'SELECT') {
                            e.preventDefault();
                            if (selectedResultIndex >= 0) {
                                toggleDlCheck(selectedResultIndex);
                                const cb = document.querySelector('.dl-check[data-index="' + selectedResultIndex + '"]');
                                if (cb) cb.checked = dlCheckedItems.has(selectedResultIndex);
                            }
                            return;
                        }

                        // Focus Trap for Modal
                        if (e.key === 'Tab') {
                            const modal = document.querySelector('#download-overlay .modal');
                            // Only include focusable elements that are currently visible
                            const focusables = Array.from(modal.querySelectorAll('button, [href], input, select, textarea, [tabindex="0"]'))
                                .filter(el => el.offsetParent !== null);

                            const first = focusables[0];
                            const last = focusables[focusables.length - 1];

                            if (e.shiftKey) {
                                if (document.activeElement === first) { e.preventDefault(); last.focus(); }
                            } else {
                                if (document.activeElement === last) { e.preventDefault(); first.focus(); }
                            }
                        }

                        if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            selectedResultIndex = Math.min(selectedResultIndex + 1, searchResults.length - 1);
                            updateDownloadResultHighlight();
                        }
                        if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            selectedResultIndex = Math.max(selectedResultIndex - 1, 0);
                            updateDownloadResultHighlight();
                        }
                        if (e.key === 'Enter') {
                            if (document.activeElement.tagName === 'SELECT') return;
                            e.preventDefault();
                            if (document.activeElement.tagName === 'INPUT' || document.activeElement.id === 'dl-search-btn') {
                                executeDownloadSearch();
                            } else if (selectedResultIndex >= 0 && searchResults.length > 0) {
                                startSelectedDownload();
                            }
                        }
                        return;
                    }

                    if (e.key === 'Escape') {
                        if (searchInput.value) { clearSearch(); searchInput.blur(); return; }
                        if (document.activeElement === searchInput) { searchInput.blur(); return; }
                        e.preventDefault();
                        localStorage.removeItem('last_nav_path');
                        window.location.href = '/';
                        return;
                    }
                    if (e.key === 'Home') {
                        e.preventDefault();
                        localStorage.removeItem('last_nav_path');
                        window.location.href = '/';
                        return;
                    }

                    if (e.ctrlKey || e.metaKey) return;

                    if (e.key.toLowerCase() === 's' && document.activeElement !== searchInput) { e.preventDefault(); searchInput.focus(); }

                    if (document.activeElement === searchInput) {
                        if (e.key === 'Enter') { e.preventDefault(); searchInput.blur(); }
                        return;
                    }

                    if (e.key.toLowerCase() === 'l') { confirmLibraryScan(); }
                    if (e.key.toLowerCase() === 'u') { e.preventDefault(); openUploadPicker(); }
                    if (e.key.toLowerCase() === 'd') { e.preventDefault(); openDownloadModal(); }
                    if (e.key.toLowerCase() === 'r') { e.preventDefault(); window.location.reload(); }
                    if (e.key.toLowerCase() === 'c') { e.preventDefault(); openMkdirModal(); }

                    // Page navigation (Shift+, = '<' prev, Shift+. = '>' next)
                    if (e.key === '<') { e.preventDefault(); gotoPage(pageInfo.page - 1); return; }
                    if (e.key === '>') { e.preventDefault(); gotoPage(pageInfo.page + 1); return; }

                    const visible = getVisibleCards();
                    if (visible.length === 0) return;
                    let vIdx = visible.indexOf(cards[currentIndex]);

                    if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        vIdx++;
                        if (vIdx >= visible.length) vIdx = visible.length - 1;
                        currentIndex = cards.indexOf(visible[vIdx]);
                        updateHighlight();
                    }
                    if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        vIdx--;
                        if (vIdx < 0) vIdx = 0;
                        currentIndex = cards.indexOf(visible[vIdx]);
                        updateHighlight();
                    }
                    if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        const backLink = document.querySelector('.back-link');
                        if (backLink) backLink.click();
                    }
                    if (e.key === 'Enter') {
                        const active = cards[currentIndex];
                        if (active) {
                            if (active.classList.contains('tab-item')) switchTab(active.dataset.target, active);
                            else if (active.tagName === 'A') active.click();
                            else {
                                const action = active.querySelector('.primary-action');
                                if (action) action.click();
                            }
                        }
                    }
                    if (e.key === ' ' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'SELECT') {
                        e.preventDefault();
                        const active = cards[currentIndex];
                        if (active && active.classList.contains('video-item')) {
                            const drawer = document.getElementById('drawer-' + active.dataset.id);
                            drawer.style.display = drawer.style.display === 'block' ? 'none' : 'block';
                        }
                    }
                    if (e.key === 'O') { e.preventDefault(); toggleSortDir(); }
                    else if (e.key === 'o') { e.preventDefault(); cycleSort(); }
                    if (e.key.toLowerCase() === 'e') { e.preventDefault(); openEditTitle(); }
                    if (e.key.toLowerCase() === 'm' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'SELECT') {
                        e.preventDefault();
                        const active = cards[currentIndex];
                        if (active && active.dataset.id !== 'BACK' && !active.classList.contains('tab-item')) openMoveModal(active);
                    }
                    if (e.key === 'Delete') {
                        const active = cards[currentIndex];
                        if (active && active.dataset.id !== 'BACK' && !active.classList.contains('tab-item')) openDelete(active);
                    }
                });

                document.addEventListener('mousemove', (e) => {
                    const card = e.target.closest('.card, .dash-card');
                    if (card) {
                        const idx = cards.indexOf(card);
                        if (idx !== -1 && currentIndex !== idx) {
                            currentIndex = idx;
                            updateHighlight(false);
                        }
                    }
                });

                document.getElementById('media-grid').addEventListener('click', (e) => {
                    if (e.target.closest('.btn') || e.target.closest('select') || e.target.tagName === 'A') return;

                    const tab = e.target.closest('.tab-item');
                    if (tab) {
                        switchTab(tab.dataset.target, tab);
                        return;
                    }

                    const card = e.target.closest('.card');
                    if (card) {
                        if (card.classList.contains('video-item')) {
                            if (!e.target.closest('.card-drawer')) {
                                const drawer = document.getElementById('drawer-' + card.dataset.id);
                                drawer.style.display = drawer.style.display === 'block' ? 'none' : 'block';
                            }
                        } else if (card.classList.contains('dir-item')) {
                            const link = card.querySelector('a.primary-action');
                            if (link) link.click();
                        }
                    }
                });

                async function scanSingle(id) {
                    const scraperIdx = document.getElementById('scrape-src-' + id).value;
                    showToast("Scanning file...");
                    const res = await fetch('/api/scan/file/' + id + '?scraper=' + scraperIdx, {method: 'POST'});
                    const data = await res.json();
                    if (data.success) { showToast("Found metadata!"); setTimeout(()=>window.location.reload(), 1000); }
                    else showToast("No metadata found.", true);
                }

                async function deleteMeta(id) {
                    await fetch('/api/meta/delete/' + id, {method: 'POST'});
                    showToast("Metadata cleared.");
                    setTimeout(()=>window.location.reload(), 500);
                }

                function openDeleteFor(id) {
                    const el = document.querySelector('[data-id="' + id + '"]');
                    if (el) openDelete(el);
                }

                // --- Batch Rename (per season) ---
                let batchRenameFiles = []; // [{ id, name }]

                function escapeBatchHtml(s) {
                    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                }

                function openBatchRename() {
                    const activeTab = document.querySelector('.tab-item.active-tab');
                    if (!activeTab) return;
                    const season = activeTab.getAttribute('data-target');
                    const container = document.getElementById('season-container-' + season);
                    if (!container) return;
                    batchRenameFiles = Array.from(container.querySelectorAll('.video-item[data-filename]')).map(c => ({
                        id: c.getAttribute('data-id'),
                        name: c.getAttribute('data-filename')
                    }));
                    const label = season === 'Unknown' ? 'Specials' : 'Season ' + season;
                    document.getElementById('batch-rename-scope').innerText =
                        batchRenameFiles.length + ' file' + (batchRenameFiles.length !== 1 ? 's' : '') + ' in ' + label;
                    document.getElementById('batch-find').value = '';
                    document.getElementById('batch-replace').value = '';
                    document.getElementById('batch-rename-err').style.display = 'none';
                    updateBatchPreview();
                    document.getElementById('batch-rename-overlay').style.display = 'flex';
                    setTimeout(() => document.getElementById('batch-find').focus(), 50);
                }

                function closeBatchRename() {
                    document.getElementById('batch-rename-overlay').style.display = 'none';
                }

                function batchMatches(find) {
                    return batchRenameFiles.filter(f => f.name.indexOf(find) !== -1);
                }

                function updateBatchPreview() {
                    const find = document.getElementById('batch-find').value;
                    const replace = document.getElementById('batch-replace').value;
                    const preview = document.getElementById('batch-rename-preview');
                    const summary = document.getElementById('batch-rename-summary');
                    const confirmBtn = document.getElementById('batch-rename-confirm');
                    const setDisabled = (d) => { confirmBtn.disabled = d; confirmBtn.style.opacity = d ? '0.5' : '1'; };

                    if (!find) {
                        preview.innerHTML = '<div style="color:var(--muted); padding:8px;">Enter text to find…</div>';
                        summary.innerText = '';
                        confirmBtn.innerText = 'Rename';
                        setDisabled(true);
                        return;
                    }
                    const matches = batchMatches(find);
                    if (matches.length === 0) {
                        preview.innerHTML = '<div style="color:var(--muted); padding:8px;">No files match "' + escapeBatchHtml(find) + '".</div>';
                        summary.innerText = '';
                        confirmBtn.innerText = 'Rename';
                        setDisabled(true);
                        return;
                    }
                    preview.innerHTML = matches.map(f => {
                        const newName = f.name.split(find).join(replace);
                        return '<div style="padding:4px 6px; border-bottom:1px solid var(--border);">'
                            + '<div style="color:var(--muted); text-decoration:line-through;">' + escapeBatchHtml(f.name) + '</div>'
                            + '<div style="color:#10b981;">' + escapeBatchHtml(newName) + '</div>'
                            + '</div>';
                    }).join('');
                    summary.innerText = matches.length + ' of ' + batchRenameFiles.length + ' file' + (batchRenameFiles.length !== 1 ? 's' : '') + ' will be renamed';
                    confirmBtn.innerText = 'Rename ' + matches.length + ' File' + (matches.length !== 1 ? 's' : '');
                    setDisabled(false);
                }

                async function confirmBatchRename() {
                    const find = document.getElementById('batch-find').value;
                    const replace = document.getElementById('batch-replace').value;
                    const errEl = document.getElementById('batch-rename-err');
                    const confirmBtn = document.getElementById('batch-rename-confirm');
                    if (!find) return;
                    const ids = batchMatches(find).map(f => f.id);
                    if (ids.length === 0) return;
                    errEl.style.display = 'none';
                    confirmBtn.disabled = true;
                    confirmBtn.innerText = 'Renaming…';
                    try {
                        const res = await fetch('/api/batch-rename', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ ids, find, replace })
                        });
                        const data = await res.json().catch(() => ({}));
                        if (res.ok) {
                            closeBatchRename();
                            showToast('Renamed ' + data.renamed + ' file' + (data.renamed !== 1 ? 's' : '') + (data.failed ? ' (' + data.failed + ' failed)' : ''), !!data.failed);
                            setTimeout(() => window.location.reload(), 600);
                        } else {
                            errEl.innerText = data.error || 'Failed to rename.';
                            errEl.style.display = 'block';
                            updateBatchPreview();
                        }
                    } catch (e) {
                        errEl.innerText = 'Request failed.';
                        errEl.style.display = 'block';
                        updateBatchPreview();
                    }
                }
                function openEditTitleFor(id) {
                    const el = document.querySelector('[data-id="' + id + '"]');
                    if (el) {
                        const idx = cards.indexOf(el);
                        if (idx !== -1) currentIndex = idx;
                        openEditTitle();
                    }
                }
                function openMoveFor(id) {
                    const el = document.querySelector('[data-id="' + id + '"]');
                    if (el) openMoveModal(el);
                }

                let itemToDelete = null;
                function deleteSelected() {
                    const active = cards[currentIndex];
                    if (active && active.dataset.id !== 'BACK' && !active.classList.contains('tab-item')) openDelete(active);
                }
                function openDelete(el) {
                    itemToDelete = el;
                    const name = el.querySelector('.search-target') ? el.querySelector('.search-target').innerText : 'Item';
                    const isDir = el.classList.contains('dir-item');
                    document.getElementById('modal-msg').innerText = name;

                    // Show/hide meta clear buttons
                    const clearBtn = document.getElementById('clear-meta-btn');
                    const clearRecBtn = document.getElementById('clear-meta-recursive-btn');
                    clearBtn.style.display = 'block';
                    clearBtn.textContent = isDir ? 'Clear Folder Metadata' : 'Clear Metadata';
                    clearRecBtn.style.display = isDir ? 'block' : 'none';

                    overlay.style.display = 'flex';
                }
                function closeDelete() { overlay.style.display = 'none'; itemToDelete = null; }
                async function confirmDelete() {
                    const id = itemToDelete.dataset.id;
                    const res = await fetch('/delete/' + id, { method: 'POST' });
                    if (res.ok) {
                        localStorage.removeItem('resume_' + id);
                        localStorage.removeItem('last_watched_' + id);
                        const dirId = btoa(currentDir).split('+').join('-').split('/').join('_').split('=').join('');
                        const remaining = document.querySelectorAll('.video-item:not([data-id="' + id + '"])');
                        if (remaining.length === 0) localStorage.removeItem('last_watched_' + dirId);
                        window.location.reload();
                    }
                    else showToast("Failed to delete", true);
                }
                document.getElementById('confirm-del').onclick = confirmDelete;
                document.getElementById('cancel-del').onclick = closeDelete;
                document.getElementById('clear-meta-btn').onclick = async function() {
                    const id = itemToDelete.dataset.id;
                    await fetch('/api/meta/delete/' + id, { method: 'POST' });
                    showToast('Metadata cleared');
                    closeDelete();
                    setTimeout(() => window.location.reload(), 500);
                };
                document.getElementById('clear-meta-recursive-btn').onclick = async function() {
                    const id = itemToDelete.dataset.id;
                    const res = await fetch('/api/meta/clear-recursive/' + id, { method: 'POST' });
                    const data = await res.json();
                    showToast('Cleared ' + (data.cleared || 0) + ' metadata files');
                    closeDelete();
                    setTimeout(() => window.location.reload(), 500);
                };

                // --- Mkdir ---
                function openMkdirModal() {
                    const mkOverlay = document.getElementById('mkdir-overlay');
                    mkOverlay.style.display = 'flex';
                    const input = document.getElementById('mkdir-name');
                    input.value = '';
                    document.getElementById('mkdir-err').style.display = 'none';
                    setTimeout(() => input.focus(), 50);
                }
                function closeMkdirModal() {
                    document.getElementById('mkdir-overlay').style.display = 'none';
                }
                async function confirmMkdir() {
                    const name = document.getElementById('mkdir-name').value.trim();
                    const errEl = document.getElementById('mkdir-err');
                    if (!name) { errEl.innerText = 'Name cannot be empty.'; errEl.style.display = 'block'; return; }
                    if (name.includes('/') || name.includes('\\\\') || name === '.' || name === '..') {
                        errEl.innerText = 'Invalid folder name.'; errEl.style.display = 'block'; return;
                    }
                    const res = await fetch('/api/mkdir?dir=' + encodeURIComponent(currentDir), {
                        method: 'POST', headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({ name })
                    });
                    if (res.ok) {
                        closeMkdirModal();
                        showToast('Folder created: ' + name);
                        setTimeout(() => window.location.reload(), 500);
                    } else {
                        const data = await res.json().catch(() => ({ error: 'Failed' }));
                        errEl.innerText = data.error || 'Failed to create folder.';
                        errEl.style.display = 'block';
                    }
                }
                document.getElementById('confirm-mkdir').onclick = confirmMkdir;
                document.getElementById('cancel-mkdir').onclick = closeMkdirModal;
                document.getElementById('mkdir-name').addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); confirmMkdir(); }
                    if (e.key === 'Escape') { e.stopPropagation(); closeMkdirModal(); }
                });

                // --- Move ---
                let moveItemId = null;
                let moveItemEl = null;
                let moveBrowseDir = '';
                let moveFolders = [];
                let moveSelectedIdx = -1;

                function openMoveModal(el) {
                    moveItemEl = el;
                    moveItemId = el.dataset.id;
                    const name = el.querySelector('.search-target')?.innerText || el.querySelector('h4')?.innerText || 'Item';
                    document.getElementById('move-item-name').innerText = 'Moving: ' + name;
                    document.getElementById('move-err').style.display = 'none';
                    document.getElementById('move-overlay').style.display = 'flex';
                    moveBrowseDir = '';
                    loadMoveFolders('');
                }

                function closeMoveModal() {
                    document.getElementById('move-overlay').style.display = 'none';
                    moveItemId = null;
                    moveItemEl = null;
                }

                async function loadMoveFolders(dir) {
                    moveBrowseDir = dir;
                    moveSelectedIdx = -1;
                    const list = document.getElementById('move-folder-list');
                    list.innerHTML = '<div style="padding:10px; color:var(--muted);">Loading...</div>';
                    updateMoveBreadcrumb();

                    try {
                        const res = await fetch('/api/folders?dir=' + encodeURIComponent(dir));
                        const data = await res.json();
                        moveFolders = data.folders || [];

                        let html = '';
                        if (dir) {
                            html += '<div class="move-folder-item" data-action="up" style="padding:10px 15px; border-bottom:1px solid var(--border); cursor:pointer; display:flex; align-items:center; gap:8px;">'
                                + '<span style="color:var(--accent);">&larr;</span> <span style="color:var(--muted);">Parent folder</span></div>';
                        }
                        if (moveFolders.length === 0 && !dir) {
                            html += '<div style="padding:15px; color:var(--muted); text-align:center;">No subfolders</div>';
                        }
                        html += moveFolders.map((f, i) => \`
                            <div class="move-folder-item" data-index="\${i}" data-folder="\${f}" style="padding:10px 15px; border-bottom:1px solid var(--border); cursor:pointer; display:flex; align-items:center; gap:8px;">
                                <span style="color:var(--folder);">&#128193;</span> \${f}
                            </div>
                        \`).join('');
                        list.innerHTML = html;
                    } catch (e) {
                        list.innerHTML = '<div style="padding:15px; color:#ef4444;">Failed to load folders</div>';
                    }
                }

                function updateMoveBreadcrumb() {
                    const bc = document.getElementById('move-breadcrumb');
                    const parts = moveBrowseDir ? moveBrowseDir.split('/') : [];
                    let html = '<span style="cursor:pointer; text-decoration:underline;" onclick="loadMoveFolders(\\'\\')">Root</span>';
                    let accumulated = '';
                    for (const p of parts) {
                        accumulated += (accumulated ? '/' : '') + p;
                        const escapedPath = accumulated.replace(/'/g, "\\\\'");
                        html += ' / <span style="cursor:pointer; text-decoration:underline;" onclick="loadMoveFolders(\\'' + escapedPath + '\\')">' + p + '</span>';
                    }
                    bc.innerHTML = html;
                }

                document.getElementById('move-folder-list').addEventListener('click', (e) => {
                    const item = e.target.closest('.move-folder-item');
                    if (!item) return;
                    if (item.dataset.action === 'up') {
                        const parts = moveBrowseDir.split('/');
                        parts.pop();
                        loadMoveFolders(parts.join('/'));
                    } else if (item.dataset.folder) {
                        const newDir = moveBrowseDir ? moveBrowseDir + '/' + item.dataset.folder : item.dataset.folder;
                        loadMoveFolders(newDir);
                    }
                });

                document.getElementById('move-folder-list').addEventListener('dblclick', (e) => {
                    const item = e.target.closest('.move-folder-item');
                    if (item && item.dataset.folder) {
                        confirmMove();
                    }
                });

                async function confirmMove() {
                    const errEl = document.getElementById('move-err');
                    errEl.style.display = 'none';

                    try {
                        const res = await fetch('/api/move', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ id: moveItemId, destDir: moveBrowseDir })
                        });
                        if (res.ok) {
                            closeMoveModal();
                            showToast('Item moved successfully');
                            setTimeout(() => window.location.reload(), 500);
                        } else {
                            const data = await res.json().catch(() => ({ error: 'Move failed' }));
                            errEl.innerText = data.error || 'Move failed';
                            errEl.style.display = 'block';
                        }
                    } catch (e) {
                        errEl.innerText = 'Move failed: ' + e.message;
                        errEl.style.display = 'block';
                    }
                }

                document.addEventListener('keydown', (e) => {
                    if (document.getElementById('move-overlay').style.display !== 'flex') return;
                    if (e.key === 'Escape') { e.stopPropagation(); closeMoveModal(); }
                    if (e.key === 'Enter') { e.preventDefault(); confirmMove(); }
                    if (e.key === 'Backspace' && document.activeElement.tagName !== 'INPUT') {
                        e.preventDefault();
                        if (moveBrowseDir) {
                            const parts = moveBrowseDir.split('/');
                            parts.pop();
                            loadMoveFolders(parts.join('/'));
                        }
                    }
                }, true);

                // --- Edit Title / Rename File ---
                let editTitleId = null;
                let editMode = 'title'; // 'title' or 'rename'
                let editOriginalFilename = '';

                function setEditMode(mode) {
                    editMode = mode;
                    const titleBtn = document.getElementById('edit-mode-title');
                    const renameBtn = document.getElementById('edit-mode-rename');
                    const heading = document.getElementById('edit-title-heading');
                    const input = document.getElementById('edit-title-input');
                    if (mode === 'title') {
                        titleBtn.style.background = 'var(--accent)'; titleBtn.style.color = 'white';
                        renameBtn.style.background = 'var(--border)'; renameBtn.style.color = 'var(--text)';
                        heading.innerText = 'Edit Title';
                        input.placeholder = 'Metadata title';
                        // Restore metadata title
                        const active = cards[currentIndex];
                        if (active) {
                            const isDir = active.classList.contains('dir-item');
                            let currentTitle;
                            if (isDir) {
                                const displayEl = active.querySelector('.dir-display-title');
                                currentTitle = displayEl ? displayEl.innerText : '';
                            } else {
                                const titleEl = active.querySelector('h4');
                                const subEl = active.querySelector('.sub-title');
                                currentTitle = subEl ? titleEl.innerText : '';
                            }
                            input.value = currentTitle || editOriginalFilename;
                        }
                    } else {
                        renameBtn.style.background = 'var(--accent)'; renameBtn.style.color = 'white';
                        titleBtn.style.background = 'var(--border)'; titleBtn.style.color = 'var(--text)';
                        heading.innerText = 'Rename File';
                        input.placeholder = 'New filename';
                        input.value = editOriginalFilename;
                    }
                    input.focus();
                    input.select();
                }

                function openEditTitle() {
                    const active = cards[currentIndex];
                    if (!active) return;
                    const isDir = active.classList.contains('dir-item');
                    const isVideo = active.classList.contains('video-item');
                    if (!isDir && !isVideo) return;
                    editTitleId = active.dataset.id;
                    let filename, currentTitle;
                    if (isDir) {
                        const folderLink = active.querySelector('.folder-link');
                        filename = active.querySelector('.dir-original-name')?.innerText || folderLink?.innerText || '';
                        const displayEl = active.querySelector('.dir-display-title');
                        currentTitle = displayEl ? displayEl.innerText : '';
                    } else {
                        const titleEl = active.querySelector('h4');
                        const subEl = active.querySelector('.sub-title');
                        filename = subEl ? subEl.innerText : (titleEl ? titleEl.innerText : '');
                        currentTitle = subEl ? titleEl.innerText : '';
                    }
                    editOriginalFilename = filename;
                    document.getElementById('edit-title-file').innerText = filename;
                    document.getElementById('edit-title-input').value = currentTitle || filename;
                    document.getElementById('edit-title-err').style.display = 'none';
                    editMode = 'title';
                    setEditMode('title');
                    document.getElementById('edit-title-overlay').style.display = 'flex';
                    setTimeout(() => {
                        const inp = document.getElementById('edit-title-input');
                        inp.focus();
                        inp.select();
                    }, 50);
                }
                function closeEditTitle() {
                    document.getElementById('edit-title-overlay').style.display = 'none';
                    editTitleId = null;
                }
                async function confirmEditTitle() {
                    const value = document.getElementById('edit-title-input').value.trim();
                    const errEl = document.getElementById('edit-title-err');
                    if (!value) { errEl.innerText = 'Cannot be empty.'; errEl.style.display = 'block'; return; }

                    if (editMode === 'rename') {
                        // Rename the actual file/folder
                        const res = await fetch('/api/rename/' + editTitleId, {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ newName: value })
                        });
                        if (res.ok) {
                            closeEditTitle();
                            showToast('File renamed');
                            setTimeout(() => window.location.reload(), 500);
                        } else {
                            const data = await res.json().catch(() => ({ error: 'Failed' }));
                            errEl.innerText = data.error || 'Failed to rename.';
                            errEl.style.display = 'block';
                        }
                    } else {
                        // Update metadata title only
                        const res = await fetch('/api/meta/title/' + editTitleId, {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ title: value })
                        });
                        if (res.ok) {
                            closeEditTitle();
                            showToast('Title updated');
                            setTimeout(() => window.location.reload(), 500);
                        } else {
                            const data = await res.json().catch(() => ({ error: 'Failed' }));
                            errEl.innerText = data.error || 'Failed to update title.';
                            errEl.style.display = 'block';
                        }
                    }
                }
                document.getElementById('edit-title-input').addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); confirmEditTitle(); }
                    if (e.key === 'Escape') { e.stopPropagation(); closeEditTitle(); }
                });

                // --- Upload ---
                function openUploadPicker() {
                    document.getElementById('upload-input').click();
                }

                function clientFormatBytes(bytes) {
                    if (!bytes) return '0 B';
                    const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
                    const i = Math.floor(Math.log(bytes) / Math.log(k));
                    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
                }

                document.getElementById('upload-input').addEventListener('change', async function() {
                    if (this.files.length === 0) return;
                    const fileList = Array.from(this.files);
                    this.value = '';

                    const progressEl = document.getElementById('upload-progress');
                    const barEl = document.getElementById('upload-bar');
                    const pctEl = document.getElementById('upload-pct');
                    const detailEl = document.getElementById('upload-detail');
                    const labelEl = document.getElementById('upload-label');
                    progressEl.style.display = 'block';

                    for (let i = 0; i < fileList.length; i++) {
                        const file = fileList[i];
                        labelEl.innerText = 'Uploading ' + (i + 1) + '/' + fileList.length + ': ' + file.name;
                        barEl.style.width = '0%';
                        pctEl.innerText = '0%';
                        detailEl.innerText = '0 B / ' + clientFormatBytes(file.size);

                        const ok = await new Promise((resolve) => {
                            const xhr = new XMLHttpRequest();
                            xhr.upload.addEventListener('progress', (e) => {
                                if (e.lengthComputable) {
                                    const pct = Math.round((e.loaded / e.total) * 100);
                                    barEl.style.width = pct + '%';
                                    pctEl.innerText = pct + '%';
                                    detailEl.innerText = clientFormatBytes(e.loaded) + ' / ' + clientFormatBytes(e.total);
                                }
                            });
                            xhr.addEventListener('load', () => {
                                if (xhr.status === 200) resolve(true);
                                else { showToast('Failed: ' + file.name, true); resolve(false); }
                            });
                            xhr.addEventListener('error', () => { showToast('Upload error: ' + file.name, true); resolve(false); });
                            xhr.open('POST', '/api/upload?dir=' + encodeURIComponent(currentDir) + '&name=' + encodeURIComponent(file.name));
                            xhr.send(file);
                        });
                    }

                    progressEl.style.display = 'none';
                    showToast('Upload complete!');
                    setTimeout(() => window.location.reload(), 500);
                });

                // --- Search & Download Modal ---
                let availableSources = [];
                let searchResults = [];
                let selectedResultIndex = -1;

                async function openDownloadModal() {
                    searchResults = [];
                    selectedResultIndex = -1;

                    const res = await fetch('/api/downloads/sources');
                    availableSources = await res.json();

                    const select = document.getElementById('dl-source-select');
                    select.innerHTML = '<option value="">Select a source...</option>' +
                        availableSources.map((s, i) => \`<option value="\${i}" \${s.disabled ? 'disabled' : ''}>\${s.name} \${s.disabled ? '(Disabled)' : ''}</option>\`).join('');

                    document.getElementById('dl-fields-container').innerHTML = '';
                    document.getElementById('dl-search-btn-container').style.display = 'none';
                    document.getElementById('dl-results-summary').style.display = 'none';
                    document.getElementById('dl-results-container').style.display = 'none';
                    document.getElementById('dl-results-list').innerHTML = '';
                    document.getElementById('dl-batch-actions').style.display = 'none';
                    document.getElementById('dl-subfolder-container').style.display = 'none';
                    document.getElementById('download-overlay').style.display = 'flex';
                    select.focus();
                }

                function closeDownloadModal() {
                    document.getElementById('download-overlay').style.display = 'none';
                    document.querySelector('#download-overlay .modal').style.maxWidth = '600px';
                }

                async function renderDownloadFields() {
                    const sourceIdx = document.getElementById('dl-source-select').value;
                    const container = document.getElementById('dl-fields-container');
                    const btnContainer = document.getElementById('dl-search-btn-container');

                    if (!sourceIdx) {
                        container.innerHTML = '';
                        btnContainer.style.display = 'none';
                        return;
                    }

                    const s = availableSources[sourceIdx];
                    btnContainer.style.display = 'block';

                    let fields = s.searchableFields;
                    if (s.dynamicFields) {
                        container.innerHTML = '<div style="padding:10px; color:var(--muted);">Loading fields...</div>';
                        try {
                            const res = await fetch('/api/downloads/sources/' + sourceIdx + '/fields');
                            const data = await res.json();
                            fields = data.fields;
                            s.searchableFields = fields;
                        } catch (e) {
                            container.innerHTML = '<div style="padding:10px; color:#e74c3c;">Failed to load fields.</div>';
                            return;
                        }
                    }

                    let html = '';

                    if (s.name === 'YouTube Channels') {
                        html += \`<div style="margin-top:10px;">
                            <a href="#" onclick="event.preventDefault(); var p=document.getElementById('dl-channel-panel'); p.style.display=p.style.display==='none'?'block':'none';" style="font-size:0.85rem; color:var(--accent);">Manage Channels</a>
                            <div id="dl-channel-panel" style="display:none; margin-top:8px; background:var(--bg); border:1px solid var(--border); border-radius:8px; padding:12px;">
                                <div style="display:flex; gap:5px;">
                                    <input type="text" id="dl-add-channel-url" class="search-box" style="flex:1; padding:8px; font-size:0.9rem;" placeholder="Paste YouTube channel URL..." autocomplete="off">
                                    <button onclick="addYouTubeChannel()" style="padding:8px 12px; background:var(--accent); color:white; border:none; border-radius:6px; cursor:pointer; white-space:nowrap;">+ Add</button>
                                </div>
                                <div id="dl-channel-list" style="margin-top:8px; max-height:120px; overflow-y:auto;"></div>
                            </div>
                        </div>\`;
                    }

                    html += fields.map(f => {
                        if (f.type === 'boolean') {
                            return \`<div style="margin-top:10px;">
                                <label style="display:flex; align-items:center; gap:10px; cursor:pointer;">
                                    <input type="checkbox" id="dl-field-\${f.name}" \${f.default ? 'checked' : ''}>
                                    <span>\${f.label}</span>
                                </label>
                            </div>\`;
                        } else if (f.type === 'list') {
                            const options = f.options.split(',').map(o => o.trim()).filter(Boolean);
                            if (options.length === 0) return '';
                            return \`<div style="margin-top:10px;">
                                <label style="display:block; font-size:0.8rem; color:var(--muted); margin-bottom:5px;">\${f.label}</label>
                                <select id="dl-field-\${f.name}" class="scrape-select" style="width:100%; padding:8px;">
                                    \${options.map(o => \`<option value="\${o}" \${f.default === o ? 'selected' : ''}>\${o}</option>\`).join('')}
                                </select>
                            </div>\`;
                        } else {
                            return \`<div style="margin-top:10px;">
                                <label style="display:block; font-size:0.8rem; color:var(--muted); margin-bottom:5px;">\${f.label}</label>
                                <input type="text" id="dl-field-\${f.name}" class="search-box" style="width:100%; padding:8px; font-size:1rem;" autocomplete="off">
                            </div>\`;
                        }
                    }).join('');

                    container.innerHTML = html;

                    if (s.name === 'YouTube Channels') {
                        renderChannelList();
                    }

                    const firstText = container.querySelector('input[type="text"]');
                    if (firstText) firstText.focus();
                }

                async function addYouTubeChannel() {
                    const input = document.getElementById('dl-add-channel-url');
                    const url = input.value.trim();
                    if (!url) return;
                    input.disabled = true;
                    input.value = 'Resolving channel...';
                    try {
                        const res = await fetch('/api/youtube/channels', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ url })
                        });
                        const data = await res.json();
                        if (!res.ok) throw new Error(data.error);
                        showToast('Channel added: ' + (data.channels[data.channels.length - 1]?.name || url));
                        input.value = '';
                        input.disabled = false;
                        renderDownloadFields();
                    } catch (e) {
                        showToast('Failed: ' + e.message, true);
                        input.value = url;
                        input.disabled = false;
                    }
                }

                async function removeYouTubeChannel(idx) {
                    try {
                        await fetch('/api/youtube/channels/' + idx, { method: 'DELETE' });
                        renderDownloadFields();
                    } catch (e) {
                        showToast('Failed to remove channel', true);
                    }
                }

                async function renderChannelList() {
                    const list = document.getElementById('dl-channel-list');
                    if (!list) return;
                    try {
                        const res = await fetch('/api/youtube/channels');
                        const channels = await res.json();
                        if (channels.length === 0) {
                            list.innerHTML = '<div style="font-size:0.8rem; color:var(--muted); padding:4px 0;">No channels added yet. Paste a URL above to add one.</div>';
                        } else {
                            list.innerHTML = channels.map((c, i) => \`
                                <div style="display:flex; align-items:center; justify-content:space-between; padding:3px 0; font-size:0.85rem;">
                                    <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">\${c.name}</span>
                                    <button onclick="removeYouTubeChannel(\${i})" style="background:none; border:none; color:var(--muted); cursor:pointer; padding:2px 6px; font-size:0.8rem;" title="Remove">&times;</button>
                                </div>
                            \`).join('');
                        }
                    } catch (e) {}
                }

                let thumbPreviewOpen = false;

                function openThumbPreview(thumbPageUrl) {
                    if (!thumbPageUrl) return;
                    const overlay = document.getElementById('thumb-preview-overlay');
                    const img = document.getElementById('thumb-preview-img');
                    img.src = thumbPageUrl;
                    overlay.style.display = 'flex';
                    thumbPreviewOpen = true;
                }

                function closeThumbPreview() {
                    document.getElementById('thumb-preview-overlay').style.display = 'none';
                    thumbPreviewOpen = false;
                }

                // Download results sorting
                const dlSortModes = ['name', 'date', 'size'];
                const dlSortLabels = { name: 'Name', date: 'Date', size: 'Size' };
                let dlSortMode = 'name';
                let dlSortAsc = true;

                function updateDlSortBadge() {
                    const badge = document.getElementById('dl-sort-badge');
                    const dir = document.getElementById('dl-sort-dir');
                    if (badge) badge.textContent = dlSortLabels[dlSortMode];
                    if (dir) dir.innerHTML = dlSortAsc ? '&#9650;' : '&#9660;';
                }

                function cycleDlSort() {
                    const idx = dlSortModes.indexOf(dlSortMode);
                    dlSortMode = dlSortModes[(idx + 1) % dlSortModes.length];
                    dlSortAsc = dlSortMode === 'name';
                    updateDlSortBadge();
                    applyDlSort();
                }

                function toggleDlSortDir() {
                    dlSortAsc = !dlSortAsc;
                    updateDlSortBadge();
                    applyDlSort();
                }

                function applyDlSort() {
                    const sorted = [...searchResults];
                    const dir = dlSortAsc ? 1 : -1;
                    sorted.sort((a, b) => {
                        if (dlSortMode === 'name') {
                            return dir * a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
                        } else if (dlSortMode === 'size') {
                            return dir * ((a.sizeBytes || 0) - (b.sizeBytes || 0));
                        } else if (dlSortMode === 'date') {
                            return dir * (a.date || '').localeCompare(b.date || '');
                        }
                        return 0;
                    });
                    searchResults = sorted;
                    renderDownloadResults();
                }

                async function executeDownloadSearch() {
                    const sourceIdx = document.getElementById('dl-source-select').value;
                    if (!sourceIdx) return;

                    const s = availableSources[sourceIdx];
                    const params = {};
                    s.searchableFields.forEach(f => {
                        const el = document.getElementById('dl-field-' + f.name);
                        if (!el) return;
                        if (f.type === 'boolean') params[f.name] = el.checked;
                        else params[f.name] = el.value;
                    });

                    document.getElementById('dl-search-btn').innerText = 'Searching...';
                    document.getElementById('dl-search-btn').disabled = true;

                    try {
                        const res = await fetch('/api/downloads/search', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ sourceIndex: parseInt(sourceIdx), params })
                        });
                        const data = await res.json();
                        searchResults = data.results || [];
                        dlSortMode = 'name';
                        dlSortAsc = true;
                        renderDownloadResults();
                    } catch (e) {
                        showToast('Search failed: ' + e.message, true);
                    } finally {
                        document.getElementById('dl-search-btn').innerText = 'Search (Enter)';
                        document.getElementById('dl-search-btn').disabled = false;
                    }
                }

                let dlCheckedItems = new Set();

                function renderDownloadResults() {
                    const container = document.getElementById('dl-results-container');
                    const summary = document.getElementById('dl-results-summary');
                    const list = document.getElementById('dl-results-list');
                    const batchActions = document.getElementById('dl-batch-actions');
                    const subfolderContainer = document.getElementById('dl-subfolder-container');
                    dlCheckedItems = new Set();

                    if (searchResults.length === 0) {
                        summary.style.display = 'none';
                        batchActions.style.display = 'none';
                        subfolderContainer.style.display = 'none';
                        list.innerHTML = '<div style="padding:15px; text-align:center; color:var(--muted);">No results found.</div>';
                    } else {
                        summary.style.display = 'flex';
                        summary.innerHTML =
                            '<span>' + searchResults.length + ' result' + (searchResults.length !== 1 ? 's' : '') + ' found &mdash; click a row to select, use the download button or press Enter to download</span>' +
                            '<span style="display:flex;">' +
                                '<button id="dl-sort-badge" onclick="cycleDlSort()" tabindex="-1" title="Sort mode (O)" style="background:var(--accent); color:white; border:none; padding:3px 8px; border-radius:4px 0 0 4px; font-size:0.7rem; font-weight:bold; cursor:pointer; text-transform:uppercase; letter-spacing:0.5px;">' + dlSortLabels[dlSortMode] + '</button>' +
                                '<button id="dl-sort-dir" onclick="toggleDlSortDir()" tabindex="-1" title="Toggle direction (Shift+O)" style="background:var(--accent); color:white; border:none; border-left:1px solid rgba(255,255,255,0.3); padding:3px 5px; border-radius:0 4px 4px 0; font-size:0.7rem; cursor:pointer;">' + (dlSortAsc ? '&#9650;' : '&#9660;') + '</button>' +
                            '</span>';
                        list.innerHTML = searchResults.map((r, i) => \`
                            <div class="dl-result-item" data-index="\${i}" style="padding:10px 15px; border-bottom:1px solid var(--border); cursor:pointer; display:flex; align-items:center; gap:10px;">
                                <input type="checkbox" class="dl-check" data-index="\${i}" onclick="event.stopPropagation(); toggleDlCheck(\${i})" style="flex-shrink:0; width:18px; height:18px; cursor:pointer;">
                                \${r.thumbnail ? \`<img \${i < 10 ? 'src="' + r.thumbnail + '"' : 'data-src="' + r.thumbnail + '"'} class="dl-thumb" data-thumb-page="\${r.thumbPage || ''}" style="width:120px; object-fit:cover; border-radius:4px; flex-shrink:0; background:var(--border);\${r.thumbPage ? ' cursor:zoom-in;' : ''}" onerror="this.style.display='none'">\` : ''}
                                <div style="flex:1; min-width:0;">
                                    <div style="font-weight:bold; word-break:break-all;">\${r.name}</div>
                                    <div style="font-size:0.8rem; color:var(--muted);">\${r.size || ''}\${r.date ? ' &bull; ' + r.date : ''}</div>
                                </div>
                                <button class="dl-item-btn" data-index="\${i}" tabindex="-1" style="flex-shrink:0; padding:6px 14px; background:var(--accent); color:white; border:none; border-radius:6px; cursor:pointer; font-size:0.8rem; white-space:nowrap;">Download</button>
                            </div>
                        \`).join('');

                        batchActions.style.display = 'flex';

                        // Show subfolder option and pre-fill with archive title if available
                        subfolderContainer.style.display = 'block';
                        const archiveTitle = searchResults[0]?.archiveTitle;
                        if (archiveTitle) {
                            document.getElementById('dl-create-subfolder').checked = true;
                            const nameInput = document.getElementById('dl-subfolder-name');
                            nameInput.style.display = 'block';
                            nameInput.value = archiveTitle;
                        } else {
                            document.getElementById('dl-create-subfolder').checked = false;
                            document.getElementById('dl-subfolder-name').style.display = 'none';
                            document.getElementById('dl-subfolder-name').value = '';
                        }
                    }

                    container.style.display = 'block';
                    container.setAttribute('tabindex', '0');
                    if (searchResults.length > 0) {
                        document.querySelector('#download-overlay .modal').style.maxWidth = '85%';
                    }
                    selectedResultIndex = searchResults.length > 0 ? 0 : -1;
                    updateDownloadResultHighlight();
                    updateBatchCount();
                }

                function toggleSubfolderName() {
                    const checked = document.getElementById('dl-create-subfolder').checked;
                    document.getElementById('dl-subfolder-name').style.display = checked ? 'block' : 'none';
                }

                function toggleDlCheck(idx) {
                    if (dlCheckedItems.has(idx)) dlCheckedItems.delete(idx);
                    else dlCheckedItems.add(idx);
                    updateBatchCount();
                }

                function updateBatchCount() {
                    const btn = document.getElementById('dl-download-selected-btn');
                    if (btn) btn.innerText = 'Download Selected (' + dlCheckedItems.size + ')';
                }

                function toggleSelectAll() {
                    const allChecked = dlCheckedItems.size === searchResults.length;
                    dlCheckedItems = allChecked ? new Set() : new Set(searchResults.map((_, i) => i));
                    document.querySelectorAll('.dl-check').forEach((cb, i) => { cb.checked = !allChecked; });
                    document.getElementById('dl-select-all-btn').innerText = allChecked ? 'Select All' : 'Deselect All';
                    updateBatchCount();
                }

                async function downloadSelected() {
                    if (dlCheckedItems.size === 0) { showToast('No items selected', true); return; }
                    const items = Array.from(dlCheckedItems).map(i => searchResults[i]);
                    await startBatchDownload(items);
                }

                async function downloadAll() {
                    if (searchResults.length === 0) return;
                    await startBatchDownload(searchResults);
                }

                async function startBatchDownload(items) {
                    const sourceIdx = document.getElementById('dl-source-select').value;
                    const createSubfolder = document.getElementById('dl-create-subfolder').checked;
                    const subfolderName = document.getElementById('dl-subfolder-name').value.trim();

                    if (createSubfolder && !subfolderName) {
                        showToast('Please enter a folder name', true);
                        document.getElementById('dl-subfolder-name').focus();
                        return;
                    }

                    showToast('Starting ' + items.length + ' download(s)...');
                    try {
                        const res = await fetch('/api/downloads/start-batch', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                sourceIndex: parseInt(sourceIdx),
                                items,
                                dir: currentDir,
                                createSubfolder,
                                subfolderName
                            })
                        });
                        if (res.ok) {
                            closeDownloadModal();
                            showToast(items.length + ' download(s) started! Check progress in Downloads.');
                        } else {
                            const err = await res.json();
                            showToast('Failed: ' + err.error, true);
                        }
                    } catch (e) {
                        showToast('Failed: ' + e.message, true);
                    }
                }

                function updateDownloadResultHighlight() {
                    const items = document.querySelectorAll('.dl-result-item');
                    items.forEach((item, i) => {
                        const btn = item.querySelector('.dl-item-btn');
                        if (i === selectedResultIndex) {
                            item.style.background = 'var(--accent)';
                            item.style.color = 'white';
                            if (btn) { btn.style.background = 'white'; btn.style.color = 'var(--accent)'; }
                            item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                            // Lazy-load thumbnail when selected
                            const thumb = item.querySelector('.dl-thumb[data-src]');
                            if (thumb) {
                                thumb.src = thumb.dataset.src;
                                thumb.removeAttribute('data-src');
                            }
                        } else {
                            item.style.background = 'transparent';
                            item.style.color = 'var(--text)';
                            if (btn) { btn.style.background = 'var(--accent)'; btn.style.color = 'white'; }
                        }
                    });
                }

                async function startSelectedDownload() {
                    if (selectedResultIndex < 0 || selectedResultIndex >= searchResults.length) return;
                    const sourceIdx = document.getElementById('dl-source-select').value;
                    const item = searchResults[selectedResultIndex];
                    const createSubfolder = document.getElementById('dl-create-subfolder')?.checked;
                    const subfolderName = document.getElementById('dl-subfolder-name')?.value?.trim();

                    if (createSubfolder && subfolderName) {
                        // Use batch endpoint for single item with subfolder
                        await startBatchDownload([item]);
                        return;
                    }

                    showToast('Starting download: ' + item.name);
                    const res = await fetch('/api/downloads/start', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ sourceIndex: parseInt(sourceIdx), item, dir: currentDir })
                    });

                    if (res.ok) {
                        closeDownloadModal();
                        showToast('Download started! Check progress in Downloads.');
                    } else {
                        const err = await res.json();
                        showToast('Failed to start: ' + err.error, true);
                    }
                }

                document.getElementById('dl-results-list').addEventListener('click', (e) => {
                    if (e.target.classList.contains('dl-check')) return;
                    const thumb = e.target.closest('.dl-thumb');
                    if (thumb) {
                        e.stopPropagation();
                        const item = thumb.closest('.dl-result-item');
                        if (item) selectedResultIndex = parseInt(item.dataset.index);
                        updateDownloadResultHighlight();
                        openThumbPreview(thumb.dataset.thumbPage);
                        return;
                    }
                    const btn = e.target.closest('.dl-item-btn');
                    if (btn) {
                        selectedResultIndex = parseInt(btn.dataset.index);
                        updateDownloadResultHighlight();
                        startSelectedDownload();
                        return;
                    }
                    const item = e.target.closest('.dl-result-item');
                    if (item) {
                        selectedResultIndex = parseInt(item.dataset.index);
                        updateDownloadResultHighlight();
                    }
                });

                window.addEventListener('pageshow', refreshUI);
            </script>
        </body></html>`;
        res.send(html);
    } catch (err) { res.status(500).send('Error reading directory.'); }
});

};
