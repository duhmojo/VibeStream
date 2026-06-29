const fs = require('fs');
const path = require('path');
const { getThemeCSS, getThemeInitScript } = require('../lib/theme');
const { parseFilename, formatDuration, getLangLabel, ISO639_MAP, getImageOrientation } = require('../lib/utils');
const { VIDEO_DIR, META_DIR, resolveVideoPath } = require('../lib/config');
const { getMetadata } = require('../lib/ffmpeg');
const { loadSettings } = require('../lib/settings');

function formatThumbTime(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
    return `${m}:${String(s).padStart(2,'0')}`;
}

module.exports = function(app) {

app.get('/player/:id', async (req, res) => {
    const fileId = req.params.id;
    const relPath = Buffer.from(fileId, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('File not found.');

    try {
        const playerSettings = loadSettings();
        const serverQuality = playerSettings.stream_quality || 'native';
        const serverTheme = playerSettings.vibe_theme || 'dark';
        const stats = fs.statSync(filePath);
        const ffprobe = await getMetadata(filePath);

        const metadataErrorHtml = ffprobe.error ? `
            <div style="background:#ef4444; color:white; padding:10px 20px; border-radius:8px; margin-bottom:20px; font-weight:bold; text-align:center;">
                ⚠️ Warning: Metadata could not be read. This file may be corrupted, incomplete, or in an unsupported format.
            </div>
        ` : '';

        const metaPath = path.join(META_DIR, `${fileId}.meta`);
        const imgPath = path.join(META_DIR, `${fileId}.png`);
        let scraped = null;
        let hasImage = false;
        if (fs.existsSync(metaPath)) {
            try { scraped = JSON.parse(fs.readFileSync(metaPath)); } catch(e){}
        }
        if (fs.existsSync(imgPath)) hasImage = true;
        const playerPosterClass = hasImage ? 'poster-' + getImageOrientation(imgPath) : 'poster-portrait';

        // Check for time-series thumbnails
        const playerThumbs = [];
        for (let ti = 1; ti <= 12; ti++) {
            const tnum = String(ti).padStart(2, '0');
            if (fs.existsSync(path.join(META_DIR, `${fileId}.thumb_${tnum}.jpg`))) {
                playerThumbs.push(tnum);
            }
        }
        let playerThumbTimes = {};
        const ptTimesPath = path.join(META_DIR, `${fileId}.thumbtimes`);
        if (fs.existsSync(ptTimesPath)) {
            try { playerThumbTimes = JSON.parse(fs.readFileSync(ptTimesPath, 'utf-8')); } catch {}
        }

        const parsedName = parseFilename(path.basename(relPath));
        const season = scraped?.season ?? parsedName.season;
        const episode = scraped?.episode ?? parsedName.episode;
        const seLabel = (season !== null && episode !== null) ? `S${String(season).padStart(2,'0')}E${String(episode).padStart(2,'0')}` : '';
        const dirId = Buffer.from(path.dirname(relPath).replace(/\\/g, '/')).toString('base64url');

        const displayTitle = scraped ? `${scraped.title}` : path.basename(filePath);
        const subLangs = ffprobe ? ffprobe.subTracks.map(t => getLangLabel(t.tags?.language, t.tags?.title)).join(', ') || 'None' : 'N/A';
        const audLangs = ffprobe ? ffprobe.audioTracks.map(t => getLangLabel(t.tags?.language, t.tags?.title)).join(', ') || 'None' : 'N/A';

        res.send(`
            <html lang="en">
            <head>
                <title>Playing: ${displayTitle}</title>
                <link rel="icon" type="image/svg+xml" href="/logo.svg">
                <link href="https://vjs.zencdn.net/8.10.0/video-js.css" rel="stylesheet" />
                <style>
                    ${getThemeCSS()}
                    body { background: #000; color: var(--text); font-family: system-ui, sans-serif; margin: 0; display: flex; flex-direction: column; align-items: center; padding-bottom: 40px; }
                    .header { width: 100%; max-width: 1200px; padding: 20px; box-sizing: border-box; display: flex; justify-content: space-between; align-items: center; transition: transform 0.4s ease, opacity 0.4s ease; }
                    .back-btn { color: var(--accent); text-decoration: none; font-weight: bold; }
                    h2 { margin: 0; font-size: 1.2rem; color: var(--muted); flex-grow: 1; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

                    .player-block { width: 100%; max-width: 1200px; box-shadow: 0 10px 30px rgba(0,0,0,0.8); }
                    .video-wrapper { background: #111; position: relative; max-height: calc(100vh - 80px); overflow: hidden; }
                    .video-wrapper .video-js { max-height: calc(100vh - 80px); }
                    @media (orientation: portrait) {
                        .player-block { max-width: 100vw; }
                    }
                    .vjs-audio-button { display: block !important; }
                    .video-js .vjs-current-time,
                    .video-js .vjs-time-divider,
                    .video-js .vjs-duration { display: block !important; }
                    .video-js .vjs-time-divider { min-width: 0; padding: 0; }
                    .video-js .vjs-progress-control .vjs-progress-holder { height: 8px; }
                    details#meta-details { background: var(--card); border-bottom-left-radius: 8px; border-bottom-right-radius: 8px; padding: 10px 20px; box-sizing: border-box; margin-top: 0; }
                    .poster { object-fit: contain; }
                    .player-thumb-strip { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 15px; padding-top: 12px; border-top: 1px solid var(--border); }
                    .player-thumb-strip .thumb-wrap { position: relative; cursor: pointer; }
                    .player-thumb-strip img { height: 80px; width: auto; object-fit: contain; border-radius: 4px; border: 2px solid transparent; opacity: 0.85; transition: 0.15s; display: block; }
                    .player-thumb-strip .thumb-wrap:hover img { border-color: var(--accent); opacity: 1; transform: scale(1.05); }
                    .player-thumb-strip img.thumb-active { border-color: #10b981; opacity: 1; }
                    .thumb-tc { position: absolute; bottom: 4px; right: 4px; background: rgba(0,0,0,0.75); color: #fff; font-size: 10px; padding: 1px 4px; border-radius: 3px; pointer-events: none; font-family: monospace; }
                    .thumb-wrap::after { content: '🖼'; position: absolute; top: 3px; right: 3px; font-size: 10px; opacity: 0; transition: opacity 0.15s; pointer-events: none; }
                    .thumb-wrap:hover::after { opacity: 0.7; }

                    #seek-osd { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); background: rgba(0,0,0,0.75); color: white; padding: 12px 24px; border-radius: 12px; font-size: 1.4rem; font-weight: bold; z-index: 10; pointer-events: none; opacity: 0; transition: opacity 0.3s; backdrop-filter: blur(4px); white-space: nowrap; text-align: center; }
                    .tap-zone { position: absolute; top: 0; bottom: 40px; width: 35%; z-index: 5; cursor: pointer; -webkit-tap-highlight-color: transparent; }
                    .tap-zone-left { left: 0; }
                    .tap-zone-right { right: 0; }
                    .tap-ripple { position: absolute; top: 50%; width: 60px; height: 60px; border-radius: 50%; background: rgba(255,255,255,0.2); transform: translate(-50%, -50%) scale(0); animation: tapRipple 0.4s ease-out forwards; pointer-events: none; }
                    @keyframes tapRipple { to { transform: translate(-50%, -50%) scale(2.5); opacity: 0; } }

                    #volume-osd { position: absolute; bottom: 80px; left: 50%; transform: translateX(-50%); background: rgba(0,0,0,0.75); color: white; padding: 10px 20px; border-radius: 8px; font-size: 1rem; font-weight: bold; z-index: 10; pointer-events: none; opacity: 0; transition: opacity 0.3s; backdrop-filter: blur(4px); display: flex; align-items: center; gap: 12px; min-width: 180px; }
                    #volume-osd .vol-bar { flex:1; height: 6px; background: rgba(255,255,255,0.2); border-radius: 3px; overflow: hidden; }
                    #volume-osd .vol-fill { height: 100%; background: var(--accent, #6366f1); border-radius: 3px; transition: width 0.1s; }

                    #stats-overlay { display: none; position: absolute; top: 15px; left: 15px; background: rgba(15, 23, 42, 0.85); color: var(--muted); padding: 15px; border-radius: 8px; font-family: monospace; font-size: 0.9rem; z-index: 10; pointer-events: none; border: 1px solid var(--border); backdrop-filter: blur(4px); }
                    #stats-overlay .stat-title { color: var(--text); font-weight: bold; margin-bottom: 8px; border-bottom: 1px solid var(--border); padding-bottom: 5px; }
                    #stats-overlay span { color: var(--accent); font-weight: bold; }

                    summary { font-weight: bold; cursor: pointer; outline: none; padding: 10px 0; color: var(--accent); }
                    .meta-block { display: flex; gap: 20px; padding: 15px 0; border-top: 1px solid var(--border); margin-top: 10px; }
                    .poster { border-radius: 8px; box-shadow: 0 4px 10px rgba(0,0,0,0.5); max-width: 100%; flex-shrink: 0; align-self: flex-start; }
                    .poster-portrait { width: 150px; }
                    .poster-landscape { width: 280px; }
                    @media (max-width: 600px) {
                        .meta-block { flex-direction: column; }
                        .poster { width: 100% !important; max-width: 300px; }
                    }
                    .meta-grid { flex-grow: 1; display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 15px; align-content: start; }
                    .meta-item { background: var(--bg); padding: 10px; border-radius: 6px; font-size: 0.9rem; }
                    .meta-item strong { color: var(--muted); display: block; font-size: 0.75rem; text-transform: uppercase; margin-bottom: 4px; }
                    .plot { grid-column: 1 / -1; font-style: italic; color: var(--muted); font-size: 0.95rem; line-height: 1.5; }
                    #player-toast { position: fixed; top: 20px; right: 20px; background: rgba(15,23,42,0.9); color: white; padding: 10px 20px; border-radius: 8px; font-weight: bold; font-size: 0.9rem; transform: translateY(-50px); opacity: 0; transition: 0.3s; z-index: 1000; pointer-events: none; }

                    body.theater .header { max-width: 100%; }
                    body.theater .header.header-hidden { transform: translateY(-100%); opacity: 0; pointer-events: none; }
                    body.theater .player-block { max-width: 100%; }
                    body.theater details#meta-details { display: none; }
                    body.theater { padding-bottom: 0; }
                    body.theater .hotkey-footer { display: none; }

                    /* Touch-friendly Video.js controls for iPad/iPhone */
                    @media (pointer: coarse) {
                        .video-js .vjs-control-bar {
                            height: 56px;
                            font-size: 1.1rem;
                        }
                        .video-js .vjs-control {
                            width: 52px;
                            height: 56px;
                        }
                        .video-js .vjs-control .vjs-icon-placeholder::before {
                            font-size: 2rem;
                            line-height: 56px;
                        }
                        .video-js .vjs-play-control {
                            width: 56px;
                        }
                        .video-js .vjs-volume-panel {
                            width: 52px;
                        }
                        .video-js .vjs-volume-panel .vjs-volume-control {
                            width: 100px;
                        }
                        .video-js .vjs-volume-bar {
                            height: 6px;
                        }
                        .video-js .vjs-progress-control .vjs-progress-holder {
                            height: 12px;
                        }
                        .video-js .vjs-progress-control .vjs-play-progress,
                        .video-js .vjs-progress-control .vjs-load-progress {
                            height: 100%;
                        }
                        .video-js .vjs-time-control {
                            font-size: 1rem;
                            line-height: 56px;
                            min-width: auto;
                            padding: 0 6px;
                        }
                        .video-js .vjs-picture-in-picture-control,
                        .video-js .vjs-fullscreen-control {
                            width: 56px;
                        }
                        .video-js .vjs-subs-caps-button,
                        .video-js .vjs-audio-button {
                            width: 56px;
                        }
                        .video-js .vjs-subs-caps-button .vjs-icon-placeholder::before,
                        .video-js .vjs-audio-button .vjs-icon-placeholder::before {
                            font-size: 2rem;
                        }
                        .video-js .vjs-menu-button-popup .vjs-menu .vjs-menu-content {
                            max-height: 300px;
                        }
                        .video-js .vjs-menu li {
                            padding: 8px 16px;
                            font-size: 1rem;
                            line-height: 1.6;
                        }
                        .video-js .vjs-menu li.vjs-selected {
                            font-weight: bold;
                        }
                        .video-js .vjs-big-play-button {
                            font-size: 4rem;
                            width: 80px;
                            height: 80px;
                            line-height: 80px;
                            border-radius: 50%;
                        }
                    }

                    /* Integrated audio/subtitle toolbar directly under the video */
                    .player-toolbar { display: flex; flex-wrap: wrap; gap: 24px; align-items: center; background: #1a1a1a; border-top: 1px solid rgba(255,255,255,0.08); padding: 10px 16px; }
                    .ptb-group { display: flex; align-items: center; gap: 8px; }
                    .ptb-label { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: bold; }
                    .track-select { background: #2a2a2a; color: #fff; border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; padding: 8px 10px; font-size: 0.9rem; max-width: 240px; cursor: pointer; }
                    .track-select:hover { border-color: var(--accent); }

                    /* Larger in-player controls (desktop) */
                    .video-js .vjs-control-bar { height: 48px; }
                    .video-js .vjs-control { width: 48px; }
                    .video-js .vjs-control .vjs-icon-placeholder::before { font-size: 1.8rem; line-height: 48px; }
                    .video-js .vjs-time-control { font-size: 0.95rem; line-height: 48px; }
                    .video-js .vjs-progress-control .vjs-progress-holder { height: 9px; }
                    .video-js .vjs-volume-panel .vjs-volume-control { width: 5em; }

                    #cast-btn:hover { color: var(--text); transform: scale(1.1); }
                    #cast-btn.casting { color: #3b82f6; }
                    #cast-btn.casting:hover { color: #60a5fa; }
                </style>
            </head>
            <body>
            ${getThemeInitScript(serverTheme)}
                <div id="player-toast"></div>
                <div class="header">
                    <a href="javascript:history.back()" class="back-btn" title="Back to Menu (Esc)">&larr; Back</a>
                    <h2>${displayTitle}</h2>
                    <div style="display:flex; align-items:center; gap:10px;">
                        <button id="cast-btn" onclick="toggleCast()" title="Cast to device (G)" style="display:none; background:none; border:none; cursor:pointer; padding:4px; color:var(--muted); transition:0.2s;">
                            <svg id="cast-icon" width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z"/></svg>
                        </button>
                    </div>
                </div>

                <div class="player-block">
                    ${metadataErrorHtml}
                    <div class="video-wrapper">
                        <video id="my-video" class="video-js vjs-default-skin vjs-big-play-centered" controls width="1200" height="675"></video>
                        <div class="tap-zone tap-zone-left" id="tap-left"></div>
                        <div class="tap-zone tap-zone-right" id="tap-right"></div>
                        <div id="seek-osd"></div>

                        <div id="volume-osd"><span id="vol-icon">🔊</span> <span id="vol-pct">100%</span><div class="vol-bar"><div class="vol-fill" id="vol-fill" style="width:100%"></div></div></div>
                        <div id="stats-overlay">
                            <div class="stat-title">📊 Stats for Nerds</div>
                            <div>Quality Profile : <span id="stat-profile" style="color: #10b981;"></span></div>
                            <div>Target Bound    : <span id="stat-target"></span></div>
                            <div>Decoded Res     : <span id="stat-res" style="color: #facc15;">Loading...</span></div>
                            <div>Player Size     : <span id="stat-size"></span></div>
                        </div>
                    </div>

                    ${(ffprobe.audioTracks.length > 1 || ffprobe.subTracks.length > 0) ? `
                    <div class="player-toolbar">
                        ${ffprobe.audioTracks.length > 1 ? `<div class="ptb-group">
                            <span class="ptb-label">Audio</span>
                            <select id="audio-select" class="track-select" title="Audio Track">
                                ${ffprobe.audioTracks.map(t => `<option value="${t.index}">${getLangLabel(t.tags?.language, t.tags?.title)}</option>`).join('')}
                            </select>
                        </div>` : ''}
                        ${ffprobe.subTracks.length > 0 ? `<div class="ptb-group">
                            <span class="ptb-label">Subtitles</span>
                            <select id="sub-select" class="track-select" title="Subtitles">
                                <option value="none">Off</option>
                                ${ffprobe.subTracks.map(t => `<option value="${t.index}">${getLangLabel(t.tags?.language, t.tags?.title)}</option>`).join('')}
                            </select>
                        </div>` : ''}
                    </div>` : ''}

                    <details id="meta-details" open>
                        <summary>File Information</summary>
                        <div class="meta-block">
                            ${hasImage ? `<img src="/meta/${fileId}.png" class="poster ${playerPosterClass}">` : ''}
                            <div class="meta-grid">
                                ${scraped && scraped.plot ? `<div class="plot">"${scraped.plot}"</div>` : ''}
                                ${scraped && scraped.rating && scraped.rating !== 'NR' ? `<div class="meta-item"><strong>Rating</strong> ${scraped.rating}</div>` : ''}
                                ${scraped && scraped.genres ? `<div class="meta-item"><strong>Genres</strong> ${scraped.genres}</div>` : ''}
                                ${scraped && scraped.releaseDate ? `<div class="meta-item"><strong>Release Date</strong> ${scraped.releaseDate}</div>` : ''}
                                ${scraped && scraped.source ? `<div class="meta-item"><strong>Source</strong> ${scraped.source}${scraped.channel ? ` &bull; ${scraped.channel}` : ''}</div>` : ''}
                                <div class="meta-item"><strong>Resolution</strong> ${ffprobe.resolution}</div>
                                <div class="meta-item"><strong>Duration</strong> ${formatDuration(ffprobe.duration)}</div>
                                <div class="meta-item"><strong>Audio Tracks</strong> ${audLangs}</div>
                                <div class="meta-item"><strong>Subtitles</strong> ${subLangs}</div>
                            </div>
                        </div>
                        ${playerThumbs.length > 0 ? `
                        <div class="player-thumb-strip" id="player-thumbstrip" data-has-poster="${hasImage && scraped ? 'true' : 'false'}">
                            ${playerThumbs.map(n => {
                                const t = playerThumbTimes[n];
                                const tc = t != null ? formatThumbTime(t) : '';
                                return `<div class="thumb-wrap" onclick="seekToThumb(${t || 0})" oncontextmenu="event.preventDefault();playerSetThumb('${n}',this.querySelector('img'))">
                                    <img src="/meta/${fileId}.thumb_${n}.jpg" title="${tc ? tc + ' (right-click to set poster)' : 'Click to seek'}">
                                    ${tc ? `<span class="thumb-tc">${tc}</span>` : ''}
                                </div>`;
                            }).join('')}
                        </div>` : ''}
                    </details>
                </div>

                <div class="hotkey-footer" style="padding:15px 20px; margin-top:20px; text-align:center; font-size:0.75rem; color:var(--muted); border-top:1px solid var(--border); line-height:1.8; width:100%; max-width:1200px; box-sizing:border-box;">
                    <span style="margin:0 6px;"><b>Space</b> Play/Pause</span>
                    <span style="margin:0 6px;"><b>&larr;</b> -10s</span>
                    <span style="margin:0 6px;"><b>&rarr;</b> +30s</span>
                    <span style="margin:0 6px;"><b>&uarr;&darr;</b> Volume</span>
                    <span style="margin:0 6px;"><b>F</b> Fullscreen</span>
                    <span style="margin:0 6px;"><b>M</b> Mute</span>
                    <span style="margin:0 6px;"><b>T</b> Theater</span>
                    <span style="margin:0 6px;"><b>A</b> Aspect Ratio</span>
                    <span style="margin:0 6px;"><b>C</b> Crop</span>
                    <span style="margin:0 6px;"><b>I</b> Info</span>
                    <span style="margin:0 6px;"><b>B</b> Stats</span>
                    <span style="margin:0 6px;"><b>E</b> Enhance</span>
                    <span style="margin:0 6px;"><b>G</b> Cast</span>
                    <span style="margin:0 6px;"><b>!</b> Capture Poster</span>
                    <span style="margin:0 6px;"><b>Esc</b> Back</span>
                </div>

                <script src="https://vjs.zencdn.net/8.10.0/video.min.js"></script>
                <script src="https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1"></script>
                <script>
                    const fileId = "${fileId}";
                    const totalDuration = ${ffprobe.duration};
                    const subTracksData = ${JSON.stringify(ffprobe.subTracks)};
                    const audioTracksData = ${JSON.stringify(ffprobe.audioTracks)};

                    if ("${seLabel}") {
                        localStorage.setItem('last_watched_${dirId}', "${seLabel}");
                    }

                    const ISO639_MAP = ${JSON.stringify(ISO639_MAP)};
                    function getLangLabel(code, title) {
                        const lower = code?.toLowerCase();
                        const lang = ISO639_MAP[lower] || (lower === 'und' || !code ? null : code);
                        if (title && title.toLowerCase() !== 'subtitles') return lang ? \`[\${lang}] \${title}\` : title;
                        return lang || 'Unknown';
                    }

                    function playerToast(msg) {
                        const pt = document.getElementById('player-toast');
                        pt.innerText = msg;
                        pt.style.transform = 'translateY(0)';
                        pt.style.opacity = '1';
                        setTimeout(() => { pt.style.transform = 'translateY(-50px)'; pt.style.opacity = '0'; }, 1500);
                    }

                    window.seekToThumb = function(time) {
                        if (player && player.readyState() >= 1) {
                            player.currentTime(time);
                            player.play();
                        } else {
                            loadStream(time);
                        }
                    };

                    window.playerSetThumb = async function(num, imgEl) {
                        const strip = document.getElementById('player-thumbstrip');
                        if (strip && strip.dataset.hasPoster === 'true') {
                            if (!confirm('Replace existing poster with this thumbnail?')) return;
                        }
                        try {
                            const res = await fetch('/api/thumbnails/${fileId}/set/' + num, { method: 'POST' });
                            if (res.ok) {
                                playerToast('Poster updated');
                                if (strip) strip.dataset.hasPoster = 'false';
                                const posterImg = document.querySelector('.poster');
                                if (posterImg) posterImg.src = '/meta/${fileId}.png?' + Date.now();
                                if (strip) strip.querySelectorAll('img').forEach(i => i.classList.remove('thumb-active'));
                                if (imgEl) imgEl.classList.add('thumb-active');
                            } else {
                                playerToast('Failed to set poster');
                            }
                        } catch(e) { playerToast('Error: ' + e.message); }
                    }

                    let currentOffset = 0;
                    // Default to an English audio track when there's more than one, else the first.
                    const defaultAudioTrack = audioTracksData.find(t => {
                        const l = (t.tags && t.tags.language || '').toLowerCase();
                        return l === 'eng' || l === 'en' || l === 'english';
                    }) || audioTracksData[0];
                    let currentAudioIdx = defaultAudioTrack ? defaultAudioTrack.index : 0;
                    let currentSubIdx = 'none';
                    let isSeeking = false;
                    let streamToken = null;
                    const streamTokenReady = fetch('/api/auth/stream-token').then(r => r.json()).then(d => {
                        streamToken = d.streamToken;
                    }).catch(() => {});

                    const aspectRatios = [
                        { label: 'Auto', padding: null },
                        { label: '16:9', padding: '56.25%' },
                        { label: '4:3', padding: '75%' },
                        { label: '21:9', padding: '42.86%' },
                        { label: '1:1', padding: '100%' }
                    ];
                    let aspectIdx = 0;
                    let cropMode = false;

                    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
                    const streamQuality = '${serverQuality}';
                    let enhanceMode = false;

                    document.getElementById('stat-profile').innerText = streamQuality.toUpperCase();
                    if (streamQuality === 'audio') document.getElementById('stat-target').innerText = 'Audio Only @ 128kbps';
                    else if (streamQuality === 'lowest') document.getElementById('stat-target').innerText = 'Max Width 256px @ 200kbps';
                    else if (streamQuality === 'ultralow') document.getElementById('stat-target').innerText = 'Max Width 426px @ 400kbps';
                    else if (streamQuality === 'low') document.getElementById('stat-target').innerText = 'Max Width 854px @ 1Mbps';
                    else if (streamQuality === 'medium') document.getElementById('stat-target').innerText = 'Max Width 1280px @ 2.5Mbps';
                    else document.getElementById('stat-target').innerText = 'Source Direct Pipe';

                    const isAudioOnly = streamQuality === 'audio';
                    const player = videojs('my-video', {
                        controls: true, fluid: !isAudioOnly, preload: 'auto', liveui: false, autoplay: true,
                        audioOnlyMode: isAudioOnly,
                        controlBar: {
                            remainingTimeDisplay: false, currentTimeDisplay: true, timeDivider: true, durationDisplay: true,
                            pictureInPictureToggle: !!document.pictureInPictureEnabled,
                            // Native track menus are replaced by custom selectors (header): the native
                            // ones don't work on Safari's HLS and can't drive subtitle burn-in.
                            subsCapsButton: false, audioTrackButton: false
                        }
                    });

                    if (isAudioOnly) {
                        const wrapper = document.querySelector('.video-wrapper');
                        wrapper.style.maxHeight = '80px';
                        const posterImg = document.querySelector('.poster');
                        if (posterImg) player.poster(posterImg.src);
                    }

                    player.ready(() => {
                        player.textTrackSettings.setValues({ backgroundColor: '#000', backgroundOpacity: '0', edgeStyle: 'raised' });
                        player.textTrackSettings.updateDisplay();
                        if (player.tech_) {
                            player.tech_.duration = () => totalDuration;
                            player.tech_.seekable = () => videojs.createTimeRange(0, totalDuration);
                        }
                    });

                    let volOsdTimer = null;
                    function showVolumeOSD() {
                        const osd = document.getElementById('volume-osd');
                        const vol = player.muted() ? 0 : player.volume();
                        const pct = Math.round(vol * 100);
                        document.getElementById('vol-pct').innerText = pct + '%';
                        document.getElementById('vol-fill').style.width = pct + '%';
                        document.getElementById('vol-icon').innerText = player.muted() || vol === 0 ? '🔇' : vol < 0.5 ? '🔉' : '🔊';
                        osd.style.opacity = '1';
                        clearTimeout(volOsdTimer);
                        volOsdTimer = setTimeout(() => { osd.style.opacity = '0'; }, 2000);
                    }
                    player.on('volumechange', showVolumeOSD);

                    player.on('loadedmetadata', () => player.duration(totalDuration));
                    player.on('durationchange', () => { if (player.duration() !== totalDuration) player.duration(totalDuration); });

                    const originalCurrentTime = player.currentTime.bind(player);
                    // Largest buffered position, in stream-relative (post-offset) seconds.
                    function bufferedEndRel() {
                        try {
                            const b = player.buffered();
                            let end = 0;
                            for (let i = 0; i < b.length; i++) end = Math.max(end, b.end(i));
                            return end;
                        } catch(e) { return 0; }
                    }
                    player.currentTime = function(seconds) {
                        if (typeof seconds === 'undefined') {
                            return isSeeking ? currentOffset : currentOffset + originalCurrentTime();
                        }
                        const target = parseFloat(seconds);
                        const rel = target - currentOffset;
                        // If the target is already transcoded/buffered, seek natively (instant).
                        // Only re-transcode (slow) when seeking outside the buffered window.
                        if (rel >= 0 && rel <= bufferedEndRel() + 0.5) {
                            originalCurrentTime(rel);
                            return this;
                        }
                        isSeeking = true;
                        loadStream(target);
                        return this;
                    };

                    // Custom audio/subtitle selectors drive stream reloads. Native track menus
                    // are unreliable on Safari's native HLS, and image-based subs (PGS/VOBSUB)
                    // can't be soft-served as WebVTT — both require re-transcoding the stream.
                    const audioSelect = document.getElementById('audio-select');
                    if (audioSelect) {
                        audioSelect.value = String(currentAudioIdx);
                        audioSelect.addEventListener('change', () => {
                            currentAudioIdx = audioSelect.value;
                            loadStream(currentOffset + originalCurrentTime());
                        });
                    }
                    const subSelect = document.getElementById('sub-select');
                    if (subSelect) {
                        subSelect.addEventListener('change', () => {
                            currentSubIdx = subSelect.value;
                            loadStream(currentOffset + originalCurrentTime());
                        });
                    }

                    let pendingSeekTimer = null;
                    function loadStream(startTime) {
                        if (startTime < 0) startTime = 0;
                        // Keep a margin before the end: seeking right up to EOF can land past the
                        // last keyframe and produce an empty transcode (black spinner / dead session).
                        const maxStart = Math.max(0, totalDuration - 3);
                        if (startTime > maxStart) startTime = maxStart;

                        isSeeking = true;
                        currentOffset = parseFloat(startTime);

                        // Coalesce rapid seeks so successive (expensive) transcode restarts don't
                        // kill each other mid-startup — only the final position actually transcodes.
                        clearTimeout(pendingSeekTimer);
                        pendingSeekTimer = setTimeout(() => doLoadStream(currentOffset), 180);
                    }

                    function tryAutoplay() {
                        const p = player.play();
                        if (p && p.catch) {
                            p.catch(() => {
                                // Autoplay-with-sound blocked: fall back to muted autoplay.
                                player.muted(true);
                                player.play().catch(() => {});
                                playerToast('Muted — tap 🔊 to enable sound');
                            });
                        }
                    }

                    function doLoadStream(startTime) {
                        const enhParam = enhanceMode ? '&enhance=1' : '';
                        // Subtitles are burned into the stream (handles image subs + Safari);
                        // 'none' omits the param so no sub track is rendered.
                        const subParam = currentSubIdx !== 'none' ? \`&sub=\${encodeURIComponent(currentSubIdx)}\` : '';
                        if (isSafari) {
                            // Safari can't play piped fMP4 — use HLS endpoint
                            const token = streamToken || '';
                            // Kill previous HLS session before starting new one
                            fetch(\`/hls/\${fileId}?token=\${encodeURIComponent(token)}\`, { method: 'DELETE' }).catch(() => {});
                            player.src({ type: 'application/x-mpegURL', src: \`/hls/\${fileId}/stream.m3u8?start=\${startTime}&audio=\${currentAudioIdx}&quality=\${streamQuality}\${enhParam}\${subParam}&token=\${encodeURIComponent(token)}\` });
                        } else {
                            player.src({ type: 'video/mp4', src: \`/stream/\${fileId}?start=\${startTime}&audio=\${currentAudioIdx}&quality=\${streamQuality}\${enhParam}\${subParam}\` });
                        }

                        player.ready(() => {
                            tryAutoplay();
                            isSeeking = false;
                        });
                    }

                    const urlParams = new URLSearchParams(window.location.search);
                    const action = urlParams.get('action');
                    const seekTo = urlParams.get('t');
                    const savedTime = localStorage.getItem('resume_' + fileId);

                    function startPlayback() {
                        if (seekTo) { loadStream(parseFloat(seekTo)); }
                        else if (action === 'resume' && savedTime) { loadStream(savedTime); }
                        else if (action === 'restart') { loadStream(0); }
                        else if (savedTime && parseFloat(savedTime) > 10) {
                            loadStream(savedTime);
                        } else { loadStream(0); }
                    }

                    // Safari needs the stream token for HLS session management
                    if (isSafari) { streamTokenReady.then(startPlayback); }
                    else { startPlayback(); }

                    // Save watch history
                    (function() {
                        try {
                            const history = JSON.parse(localStorage.getItem('watch_history') || '[]');
                            const filtered = history.filter(h => h.id !== fileId);
                            filtered.unshift({ id: fileId, title: ${JSON.stringify(displayTitle)}, hasImage: ${hasImage}, ts: Date.now() });
                            localStorage.setItem('watch_history', JSON.stringify(filtered.slice(0, 20)));
                        } catch(e) {}
                    })();

                    setInterval(() => {
                        if (!player.paused()) localStorage.setItem('resume_' + fileId, player.currentTime());
                        if (document.getElementById('stats-overlay').style.display === 'block') {
                            document.getElementById('stat-res').innerText = player.videoWidth() + 'x' + player.videoHeight();
                            document.getElementById('stat-size').innerText = player.currentWidth() + 'x' + player.currentHeight();
                        }
                    }, 2000);

                    document.addEventListener('keydown', (e) => {
                        if (document.activeElement.tagName === 'INPUT') return;
                        switch(e.code) {
                            case 'Space': case 'KeyK': e.preventDefault(); player.paused() ? player.play() : player.pause(); break;
                            case 'ArrowRight': e.preventDefault(); player.currentTime(player.currentTime() + 30); break;
                            case 'ArrowLeft': e.preventDefault(); player.currentTime(player.currentTime() - 10); break;
                            case 'ArrowUp': e.preventDefault(); player.volume(Math.min(player.volume() + 0.1, 1)); break;
                            case 'ArrowDown': e.preventDefault(); player.volume(Math.max(player.volume() - 0.1, 0)); break;
                            case 'KeyF': e.preventDefault(); player.isFullscreen() ? player.exitFullscreen() : player.requestFullscreen(); break;
                            case 'KeyM': e.preventDefault(); player.muted(!player.muted()); break;
                            case 'KeyI': e.preventDefault(); const details = document.getElementById('meta-details'); details.open = !details.open; break;
                            case 'KeyA':
                                e.preventDefault();
                                aspectIdx = (aspectIdx + 1) % aspectRatios.length;
                                const ar = aspectRatios[aspectIdx];
                                const vjsEl = document.querySelector('.video-js');
                                const vidEl = player.tech_.el_;
                                if (ar.padding) {
                                    vjsEl.style.paddingTop = ar.padding;
                                    vjsEl.style.height = '0';
                                    vidEl.style.objectFit = 'fill';
                                } else {
                                    vjsEl.style.paddingTop = '';
                                    vjsEl.style.height = '';
                                    vidEl.style.objectFit = cropMode ? 'cover' : '';
                                }
                                playerToast('Aspect: ' + ar.label);
                                break;
                            case 'KeyC':
                                e.preventDefault();
                                cropMode = !cropMode;
                                const vid = player.tech_.el_;
                                vid.style.objectFit = cropMode ? 'cover' : (aspectIdx > 0 ? 'fill' : '');
                                playerToast('Crop: ' + (cropMode ? 'On' : 'Off'));
                                break;
                            case 'KeyB':
                                e.preventDefault();
                                const stats = document.getElementById('stats-overlay');
                                stats.style.display = stats.style.display === 'none' ? 'block' : 'none';
                                break;
                            case 'KeyT':
                                e.preventDefault();
                                const isTheater = document.body.classList.toggle('theater');
                                const hdr = document.querySelector('.header');
                                clearTimeout(window._theaterHeaderTimer);
                                if (isTheater) {
                                    window._theaterHeaderTimer = setTimeout(() => hdr.classList.add('header-hidden'), 2000);
                                } else {
                                    hdr.classList.remove('header-hidden');
                                }
                                playerToast('Theater: ' + (isTheater ? 'On' : 'Off'));
                                break;
                            case 'Escape': case 'Backspace': e.preventDefault(); window.history.back(); break;
                            case 'KeyE':
                                e.preventDefault();
                                enhanceMode = !enhanceMode;
                                playerToast('Enhance: ' + (enhanceMode ? 'On' : 'Off'));
                                loadStream(player.currentTime() + currentOffset);
                                break;
                            case 'KeyG': e.preventDefault(); toggleCast(); break;
                            case 'Digit1':
                                if (!e.shiftKey) break;
                                e.preventDefault();
                                (async () => {
                                    const t = player.currentTime();
                                    playerToast('Capturing frame...');
                                    try {
                                        const r = await fetch('/api/thumbnails/${fileId}/capture?time=' + t, { method: 'POST' });
                                        if (r.ok) {
                                            playerToast('Poster saved');
                                            const posterImg = document.querySelector('.poster');
                                            if (posterImg) posterImg.src = '/meta/${fileId}.png?' + Date.now();
                                            const strip = document.getElementById('player-thumbstrip');
                                            if (strip) strip.dataset.hasPoster = 'false';
                                        } else {
                                            playerToast('Capture failed');
                                        }
                                    } catch(err) { playerToast('Error: ' + err.message); }
                                })();
                                break;
                        }
                    });

                    // Scroll to top when exiting fullscreen
                    player.on('fullscreenchange', () => {
                        if (!player.isFullscreen()) {
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                        }
                    });

                    // --- Tap-to-seek zones ---
                    (function() {
                        const STEP = 10;
                        const TAP_WINDOW = 400;
                        let seekCount = 0;
                        let seekDir = 0;
                        let seekTimer = null;
                        let seekOsdTimer = null;
                        // Per-zone: track whether first tap is pending (for play/pause vs seek)
                        let firstTapTimer = null;
                        let firstTapZone = null;

                        function fmtClock(sec) {
                            sec = Math.max(0, Math.floor(sec));
                            const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
                            const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
                            return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
                        }
                        function showSeekOSD(seconds, direction) {
                            const osd = document.getElementById('seek-osd');
                            const arrow = direction < 0 ? '⏪' : '⏩';
                            const target = Math.max(0, Math.min(totalDuration, player.currentTime() + seconds * direction));
                            osd.innerHTML = '<div style="font-size:1.4rem;">' + arrow + ' ' + Math.abs(seconds) + 's</div>'
                                + '<div style="font-size:0.95rem; font-weight:normal; margin-top:4px;">' + fmtClock(target) + ' / ' + fmtClock(totalDuration) + '</div>';
                            osd.style.opacity = '1';
                            clearTimeout(seekOsdTimer);
                            seekOsdTimer = setTimeout(() => { osd.style.opacity = '0'; }, 800);
                        }

                        function addRipple(zone, x, y) {
                            const rect = zone.getBoundingClientRect();
                            const ripple = document.createElement('div');
                            ripple.className = 'tap-ripple';
                            ripple.style.left = (x - rect.left) + 'px';
                            ripple.style.top = (y - rect.top) + 'px';
                            zone.appendChild(ripple);
                            setTimeout(() => ripple.remove(), 400);
                        }

                        function commitSeek() {
                            if (seekCount === 0) return;
                            const amount = seekCount * STEP * seekDir;
                            player.currentTime(player.currentTime() + amount);
                            seekCount = 0;
                            seekDir = 0;
                        }

                        function addSeekTap(direction, x, y, zone) {
                            if (seekDir !== 0 && seekDir !== direction) {
                                commitSeek();
                            }
                            seekDir = direction;
                            seekCount++;
                            addRipple(zone, x, y);
                            showSeekOSD(seekCount * STEP, direction);
                            clearTimeout(seekTimer);
                            seekTimer = setTimeout(commitSeek, TAP_WINDOW);
                        }

                        function onZoneTap(dir, x, y, zone) {
                            if (firstTapTimer && firstTapZone === zone) {
                                // 2nd+ tap — cancel single-tap play/pause, start/continue seeking
                                clearTimeout(firstTapTimer);
                                firstTapTimer = null;
                                firstTapZone = null;
                                addSeekTap(dir, x, y, zone);
                            } else if (seekCount > 0 && seekDir === dir) {
                                // Already seeking in this direction — accumulate
                                addSeekTap(dir, x, y, zone);
                            } else {
                                // First tap — wait to see if another follows
                                clearTimeout(firstTapTimer);
                                firstTapZone = zone;
                                const savedX = x, savedY = y;
                                firstTapTimer = setTimeout(() => {
                                    firstTapTimer = null;
                                    firstTapZone = null;
                                    // No second tap came — toggle play/pause
                                    player.paused() ? player.play() : player.pause();
                                }, 250);
                            }
                        }

                        ['tap-left', 'tap-right'].forEach(id => {
                            const zone = document.getElementById(id);
                            const dir = id === 'tap-left' ? -1 : 1;

                            zone.addEventListener('click', (e) => {
                                if (e.target.closest('.vjs-control-bar') || e.target.closest('.vjs-menu')) return;
                                onZoneTap(dir, e.clientX, e.clientY, zone);
                            });

                            zone.addEventListener('touchend', (e) => {
                                if (e.target.closest('.vjs-control-bar') || e.target.closest('.vjs-menu')) return;
                                e.preventDefault();
                                const t = e.changedTouches[0];
                                onZoneTap(dir, t.clientX, t.clientY, zone);
                            });
                        });
                    })();

                    // Cleanup HLS session on page exit (Safari)
                    if (isSafari) {
                        window.addEventListener('beforeunload', () => {
                            const token = streamToken || '';
                            fetch(\`/hls/\${fileId}?token=\${encodeURIComponent(token)}\`, { method: 'DELETE', keepalive: true }).catch(() => {});
                        });
                    }

                    // --- Chromecast Integration ---
                    let castSession = null;

                    window['__onGCastApiAvailable'] = function(isAvailable) {
                        if (!isAvailable) return;
                        const castContext = cast.framework.CastContext.getInstance();
                        castContext.setOptions({
                            receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
                            autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
                        });

                        document.getElementById('cast-btn').style.display = 'block';

                        castContext.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, (e) => {
                            const btn = document.getElementById('cast-btn');
                            if (e.sessionState === cast.framework.SessionState.SESSION_STARTED ||
                                e.sessionState === cast.framework.SessionState.SESSION_RESUMED) {
                                castSession = castContext.getCurrentSession();
                                btn.classList.add('casting');
                                castToDevice();
                                playerToast('Connected to ' + castSession.getCastDevice().friendlyName);
                            } else if (e.sessionState === cast.framework.SessionState.SESSION_ENDED) {
                                castSession = null;
                                btn.classList.remove('casting');
                                playerToast('Cast disconnected');
                            }
                        });
                    };

                    function toggleCast() {
                        if (!window.cast || !cast.framework) {
                            playerToast('Cast SDK not available');
                            return;
                        }
                        const castContext = cast.framework.CastContext.getInstance();
                        if (castSession) {
                            castSession.endSession(true);
                        } else {
                            castContext.requestSession().catch(e => {
                                if (e !== 'cancel') playerToast('Cast error: ' + e);
                            });
                        }
                    }

                    function castToDevice() {
                        if (!castSession || !streamToken) {
                            if (!streamToken) playerToast('No stream token available');
                            return;
                        }

                        const currentTime = player.currentTime();
                        const quality = streamQuality;
                        const audio = currentAudioIdx;

                        // Build the stream URL the Chromecast will fetch directly
                        const baseUrl = window.location.origin;
                        const subQ = currentSubIdx !== 'none' ? '&sub=' + encodeURIComponent(currentSubIdx) : '';
                        const streamUrl = baseUrl + '/stream/' + fileId + '?start=' + currentTime + '&audio=' + audio + '&quality=' + quality + subQ + '&tk=' + streamToken;

                        const mediaInfo = new chrome.cast.media.MediaInfo(streamUrl, 'video/mp4');
                        mediaInfo.metadata = new chrome.cast.media.GenericMediaMetadata();
                        mediaInfo.metadata.title = ${JSON.stringify(displayTitle)};
                        ${hasImage ? `mediaInfo.metadata.images = [new chrome.cast.Image(baseUrl + '/meta/${fileId}.png')];` : ''}

                        const request = new chrome.cast.media.LoadRequest(mediaInfo);
                        request.currentTime = 0; // Stream already starts at the offset

                        castSession.loadMedia(request).then(() => {
                            player.pause();
                            playerToast('Now casting');
                        }).catch(e => {
                            playerToast('Cast load failed: ' + e);
                        });
                    }
                </script>
            </body>
            </html>
        `);
    } catch (err) { res.status(500).send('Error loading player: ' + err.message); }
});

};
