const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getThemeCSS, getThemeInitScript } = require('../lib/theme');
const { downloadSources, activeDownloads } = require('../lib/downloads');
const { loadSettings, saveSettings } = require('../lib/settings');
const { VIDEO_DIR, META_DIR } = require('../lib/config');

function resolveDownloadDir(dir, deviceCode) {
    if (!dir) return { targetDir: VIDEO_DIR, baseDir: VIDEO_DIR };
    const resolved = path.resolve(VIDEO_DIR, dir);
    if (!resolved.startsWith(VIDEO_DIR)) return null;
    return { targetDir: resolved, baseDir: VIDEO_DIR };
}

function relPathForMeta(filePath, baseDir) {
    return path.relative(VIDEO_DIR, filePath);
}

module.exports = function(app) {

app.get('/downloads', (req, res) => {
    res.send(`
        <html lang="en"><head><title>VibeStream Downloads</title><link rel="icon" type="image/svg+xml" href="/logo.svg">
        <style>
            ${getThemeCSS()}
            body { background: var(--bg); color: var(--text); font-family: system-ui; padding: 2rem; max-width: 800px; margin: 0 auto; }
            .box { background: var(--card); padding: 30px; border-radius: 12px; margin-bottom: 20px; box-shadow: 0 4px 6px rgba(0,0,0,0.3); }
            h2 { color: var(--accent); margin-top: 0; border-bottom: 1px solid var(--border); padding-bottom: 10px; display: flex; align-items: center; gap: 10px; }
            .dl-item { background: var(--bg); padding: 15px; border-radius: 8px; margin-bottom: 15px; border: 1px solid var(--border); }
            .dl-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
            .dl-name { font-weight: bold; font-size: 1.1rem; word-break: break-all; }
            .dl-status { font-size: 0.8rem; text-transform: uppercase; padding: 2px 6px; border-radius: 4px; font-weight: bold; }
            .status-downloading { background: #3b82f6; color: white; }
            .status-complete { background: #10b981; color: white; }
            .status-error { background: #ef4444; color: white; }
            .status-cancelled { background: var(--muted); color: white; }
            .status-queued { background: #a855f7; color: white; }
            .status-starting { background: #f59e0b; color: white; }
            .progress-bg { background: var(--border); height: 8px; border-radius: 4px; overflow: hidden; margin: 10px 0; }
            .progress-bar { background: var(--accent); height: 100%; transition: width 0.3s; }
            .dl-detail { font-size: 0.85rem; color: var(--muted); display: flex; justify-content: space-between; }
            .btn-cancel { background: #ef4444; border: none; color: white; padding: 6px 12px; border-radius: 4px; cursor: pointer; font-size: 0.8rem; }
            .btn-cancel-all { background: #ef4444; border: none; color: white; padding: 8px 16px; border-radius: 6px; cursor: pointer; font-size: 0.9rem; font-weight: bold; }
            .btn-clear { background: var(--border); border: none; color: var(--text); padding: 8px 16px; border-radius: 6px; cursor: pointer; font-size: 0.9rem; }
        </style></head>
        <body>
        ${getThemeInitScript(loadSettings().vibe_theme)}
            <a href="/" style="color:var(--folder); text-decoration:none; font-weight:bold; display: inline-block; margin-bottom: 20px;">&larr; Back to Library</a>
            <div class="box">
                <h2>📥 Active Downloads</h2>
                <div id="dl-actions" style="display:none; margin-bottom:15px; display:flex; gap:10px; flex-wrap:wrap;"></div>
                <div id="dl-list">Loading...</div>
            </div>
            <script>
                async function refresh() {
                    const res = await fetch('/api/downloads/status');
                    const data = await res.json();
                    const container = document.getElementById('dl-list');
                    const actions = document.getElementById('dl-actions');
                    const ids = Object.keys(data);

                    if (ids.length === 0) {
                        container.innerHTML = '<p style="color:var(--muted);">No active downloads.</p>';
                        actions.style.display = 'none';
                        return;
                    }

                    const cancellable = ids.filter(id => ['downloading','starting','queued'].includes(data[id].status));
                    const finished = ids.filter(id => ['complete','error','cancelled'].includes(data[id].status));

                    let actionsHtml = '';
                    if (cancellable.length > 1) {
                        actionsHtml += '<button class="btn-cancel-all" onclick="cancelAll()">Cancel All (' + cancellable.length + ')</button>';
                    }
                    if (finished.length > 0) {
                        actionsHtml += '<button class="btn-clear" onclick="clearFinished()">Clear Finished (' + finished.length + ')</button>';
                    }
                    actions.style.display = actionsHtml ? 'flex' : 'none';
                    actions.innerHTML = actionsHtml;

                    container.innerHTML = ids.map(id => {
                        const dl = data[id];
                        const statusClass = 'status-' + dl.status;
                        const canCancel = ['downloading','starting','queued'].includes(dl.status);
                        return \`
                            <div class="dl-item">
                                <div class="dl-header">
                                    <div class="dl-name">\${dl.name}</div>
                                    <div class="dl-status \${statusClass}">\${dl.status}</div>
                                </div>
                                <div class="dl-detail">
                                    <span>Source: \${dl.source}</span>
                                    \${canCancel ?
                                        \`<button class="btn-cancel" onclick="cancelDownload('\${id}')">Cancel</button>\` : ''}
                                </div>
                                <div class="progress-bg">
                                    <div class="progress-bar" style="width: \${dl.progress}%"></div>
                                </div>
                                <div class="dl-detail">
                                    <span>\${dl.detail || ''}</span>
                                    <span>\${dl.progress}%</span>
                                </div>
                                \${dl.error ? \`<div style="color:#ef4444; font-size:0.8rem; margin-top:5px;">Error: \${dl.error}</div>\` : ''}
                            </div>
                        \`;
                    }).join('');
                }

                async function cancelDownload(id) {
                    if (confirm('Cancel this download?')) {
                        await fetch('/api/downloads/cancel/' + id, { method: 'POST' });
                        refresh();
                    }
                }

                async function cancelAll() {
                    if (!confirm('Cancel all active downloads?')) return;
                    const res = await fetch('/api/downloads/status');
                    const data = await res.json();
                    const ids = Object.keys(data).filter(id => ['downloading','starting','queued'].includes(data[id].status));
                    await Promise.all(ids.map(id => fetch('/api/downloads/cancel/' + id, { method: 'POST' })));
                    refresh();
                }

                async function clearFinished() {
                    await fetch('/api/downloads/clear-finished', { method: 'POST' });
                    refresh();
                }

                setInterval(refresh, 2000);
                refresh();

                document.addEventListener('keydown', (e) => {
                    if (e.key === 'Escape' || e.key === 'ArrowLeft') {
                        e.preventDefault();
                        history.back();
                    }
                });
            </script>
        </body></html>
    `);
});

app.get('/api/downloads/sources', async (req, res) => {
    const sources = [];
    for (let i = 0; i < downloadSources.length; i++) {
        const s = downloadSources[i];
        const isAsync = typeof s.searchableFields === 'function';
        sources.push({
            index: i,
            name: s.name,
            disabled: s.disabled(),
            dynamicFields: isAsync,
            searchableFields: isAsync ? [] : s.searchableFields
        });
    }
    res.json(sources);
});

app.get('/api/downloads/sources/:index/fields', async (req, res) => {
    const s = downloadSources[parseInt(req.params.index)];
    if (!s) return res.status(404).json({ error: 'Source not found' });
    try {
        const fields = typeof s.searchableFields === 'function'
            ? await s.searchableFields({ deviceCode: req.deviceCode })
            : s.searchableFields;
        res.json({ fields });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/youtube/channels', (req, res) => {
    const settings = loadSettings();
    res.json(settings.youtube_channels || []);
});

app.post('/api/youtube/channels', async (req, res) => {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'URL is required' });

    try {
        const result = await new Promise((resolve, reject) => {
            const proc = require('child_process').spawn('yt-dlp', [
                '--flat-playlist', '--playlist-end', '1',
                '--print', 'playlist_title',
                '--no-warnings', url
            ]);
            let stdout = '', stderr = '';
            proc.stdout.on('data', d => stdout += d);
            proc.stderr.on('data', d => stderr += d);
            proc.on('close', code => {
                if (stdout.trim()) resolve(stdout.trim().split('\n')[0]);
                else reject(new Error(stderr.trim() || 'Could not resolve channel name'));
            });
            proc.on('error', reject);
        });

        const channelName = result || url;
        const settings = loadSettings();
        if (!settings.youtube_channels) settings.youtube_channels = [];

        const baseUrl = url.replace(/\/(videos|streams|shorts|playlists|community)\/?$/, '');

        if (settings.youtube_channels.some(c => c.url === baseUrl + '/videos' || c.url === baseUrl + '/streams')) {
            return res.json({ message: 'Channel already saved', channels: settings.youtube_channels });
        }

        settings.youtube_channels.push({ name: channelName + ' - Videos', url: baseUrl + '/videos' });
        settings.youtube_channels.push({ name: channelName + ' - Live', url: baseUrl + '/streams' });
        saveSettings(settings);
        res.json({ message: 'Channel added', channels: settings.youtube_channels });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/youtube/channels/:index', (req, res) => {
    const settings = loadSettings();
    if (!settings.youtube_channels) settings.youtube_channels = [];
    const idx = parseInt(req.params.index);
    if (idx < 0 || idx >= settings.youtube_channels.length) {
        return res.status(404).json({ error: 'Channel not found' });
    }
    settings.youtube_channels.splice(idx, 1);
    saveSettings(settings);
    res.json({ channels: settings.youtube_channels });
});

app.post('/api/downloads/search', async (req, res) => {
    const { sourceIndex, params } = req.body;
    const s = downloadSources[sourceIndex];
    if (!s || s.disabled()) return res.status(400).json({ error: 'Invalid or disabled source' });
    try {
        const results = await s.query(params);
        res.json({ results });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/downloads/start', async (req, res) => {
    const { sourceIndex, item, dir } = req.body;
    const s = downloadSources[sourceIndex];
    if (!s || s.disabled()) return res.status(400).json({ error: 'Invalid or disabled source' });

    const resolved = resolveDownloadDir(dir, req.deviceCode);
    if (!resolved || !fs.existsSync(resolved.targetDir)) {
        return res.status(403).json({ error: 'Invalid target directory' });
    }
    const targetDir = resolved.targetDir;
    const baseDir = resolved.baseDir;

    const downloadId = crypto.randomBytes(8).toString('hex');
    const targetPath = path.join(targetDir, item.name);

    activeDownloads[downloadId] = {
        name: item.name,
        progress: 0,
        status: 'starting',
        source: s.name,
        startTime: Date.now(),
        detail: 'Connecting...'
    };

    try {
        const cancel = await s.download(item, targetPath, (progress, detail) => {
            if (activeDownloads[downloadId]) {
                activeDownloads[downloadId].progress = progress;
                activeDownloads[downloadId].detail = detail;
                activeDownloads[downloadId].status = 'downloading';
            }
        }, () => {
            if (activeDownloads[downloadId]) {
                activeDownloads[downloadId].progress = 100;
                activeDownloads[downloadId].status = 'complete';
                activeDownloads[downloadId].detail = 'Download finished.';
                setTimeout(() => delete activeDownloads[downloadId], 30000);
            }
            if (item.meta && fs.existsSync(targetPath)) {
                try {
                    const relPath = relPathForMeta(targetPath, baseDir);
                    const safeId = Buffer.from(relPath).toString('base64url');
                    const metaPath = path.join(META_DIR, `${safeId}.meta`);
                    const imgPath = path.join(META_DIR, `${safeId}.png`);
                    fs.writeFileSync(metaPath, JSON.stringify(item.meta));
                    if (item.meta.posterUrl) {
                        fetch(item.meta.posterUrl)
                            .then(r => r.arrayBuffer())
                            .then(buf => fs.writeFileSync(imgPath, Buffer.from(buf)))
                            .catch(() => {});
                    }
                } catch (e) { console.warn('[Meta] Failed to write metadata:', e.message); }
            }
        }, (err) => {
            if (activeDownloads[downloadId]) {
                activeDownloads[downloadId].status = 'error';
                activeDownloads[downloadId].error = err.message;
                setTimeout(() => delete activeDownloads[downloadId], 60000);
            }
        });
        activeDownloads[downloadId].cancel = cancel;
        res.json({ downloadId });
    } catch (e) {
        delete activeDownloads[downloadId];
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/downloads/start-batch', async (req, res) => {
    const { sourceIndex, items, dir, createSubfolder, subfolderName } = req.body;
    const s = downloadSources[sourceIndex];
    if (!s || s.disabled()) return res.status(400).json({ error: 'Invalid or disabled source' });
    if (!items || items.length === 0) return res.status(400).json({ error: 'No items to download' });

    const resolved = resolveDownloadDir(dir, req.deviceCode);
    if (!resolved || !fs.existsSync(resolved.targetDir)) {
        return res.status(403).json({ error: 'Invalid target directory' });
    }
    let targetDir = resolved.targetDir;
    const baseDir = resolved.baseDir;

    if (createSubfolder && subfolderName) {
        const safeName = subfolderName.replace(/[<>:"/\\|?*]/g, '_').trim();
        targetDir = path.join(targetDir, safeName);
        if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
        }
    }

    const downloadIds = [];
    for (const item of items) {
        const downloadId = crypto.randomBytes(8).toString('hex');
        const targetPath = path.join(targetDir, item.name);

        activeDownloads[downloadId] = {
            name: item.name,
            progress: 0,
            status: 'queued',
            source: s.name,
            startTime: Date.now(),
            detail: 'Queued...'
        };
        downloadIds.push({ downloadId, item, targetPath });
    }

    // Start downloads sequentially to avoid overwhelming the source
    (async () => {
        for (const { downloadId, item, targetPath } of downloadIds) {
            if (!activeDownloads[downloadId] || activeDownloads[downloadId].status === 'cancelled') continue;
            activeDownloads[downloadId].status = 'starting';
            activeDownloads[downloadId].detail = 'Connecting...';
            try {
                await new Promise((resolve, reject) => {
                    s.download(item, targetPath, (progress, detail) => {
                        if (activeDownloads[downloadId]) {
                            activeDownloads[downloadId].progress = progress;
                            activeDownloads[downloadId].detail = detail;
                            activeDownloads[downloadId].status = 'downloading';
                        }
                    }, () => {
                        if (activeDownloads[downloadId]) {
                            activeDownloads[downloadId].progress = 100;
                            activeDownloads[downloadId].status = 'complete';
                            activeDownloads[downloadId].detail = 'Download finished.';
                            setTimeout(() => delete activeDownloads[downloadId], 30000);
                        }
                        if (item.meta && fs.existsSync(targetPath)) {
                            try {
                                const relPath = relPathForMeta(targetPath, baseDir);
                                const safeId = Buffer.from(relPath).toString('base64url');
                                const metaPath = path.join(META_DIR, `${safeId}.meta`);
                                const imgPath = path.join(META_DIR, `${safeId}.png`);
                                fs.writeFileSync(metaPath, JSON.stringify(item.meta));
                                if (item.meta.posterUrl) {
                                    fetch(item.meta.posterUrl)
                                        .then(r => r.arrayBuffer())
                                        .then(buf => fs.writeFileSync(imgPath, Buffer.from(buf)))
                                        .catch(() => {});
                                }
                            } catch (e) { console.warn('[Meta] Failed to write metadata:', e.message); }
                        }
                        resolve();
                    }, (err) => {
                        if (activeDownloads[downloadId]) {
                            activeDownloads[downloadId].status = 'error';
                            activeDownloads[downloadId].error = err.message;
                            setTimeout(() => delete activeDownloads[downloadId], 60000);
                        }
                        resolve(); // Continue to next item even on error
                    }).then(cancel => {
                        if (activeDownloads[downloadId]) {
                            activeDownloads[downloadId].cancel = cancel;
                        }
                    });
                });
            } catch (e) {
                if (activeDownloads[downloadId]) {
                    activeDownloads[downloadId].status = 'error';
                    activeDownloads[downloadId].error = e.message;
                    setTimeout(() => delete activeDownloads[downloadId], 60000);
                }
            }
        }
    })();

    res.json({ downloadIds: downloadIds.map(d => d.downloadId), targetDir: path.relative(VIDEO_DIR, targetDir) });
});

app.get('/api/downloads/status', (req, res) => {
    // Scrub cancel function before sending to client
    const status = {};
    Object.keys(activeDownloads).forEach(id => {
        const { cancel, ...rest } = activeDownloads[id];
        status[id] = rest;
    });
    res.json(status);
});

app.post('/api/downloads/cancel/:id', (req, res) => {
    const dl = activeDownloads[req.params.id];
    if (!dl) return res.status(404).send('Download not found.');
    if (dl.cancel) dl.cancel();
    dl.status = 'cancelled';
    dl.detail = 'Download cancelled by user.';
    setTimeout(() => delete activeDownloads[req.params.id], 5000);
    res.sendStatus(200);
});

// Write metadata for extension downloads
function writeExtMeta(filePath, meta, baseDir) {
    if (!meta || !meta.title) return;
    try {
        const relPath = relPathForMeta(filePath, baseDir);
        const safeId = Buffer.from(relPath).toString('base64url');
        const metaPath = path.join(require('../lib/config').META_DIR, `${safeId}.meta`);
        const imgPath = path.join(require('../lib/config').META_DIR, `${safeId}.png`);
        fs.writeFileSync(metaPath, JSON.stringify(meta));
        if (meta.posterUrl) {
            fetch(meta.posterUrl)
                .then(r => r.arrayBuffer())
                .then(buf => fs.writeFileSync(imgPath, Buffer.from(buf)))
                .catch(() => {});
        }
    } catch (e) { console.warn('[Extension DL] Meta write error:', e.message); }
}

// Extension-friendly download: submit a URL + target dir + filename
app.post('/api/downloads/url', async (req, res) => {
    const { url, dir, filename, pageUrl } = req.body;
    if (!url) return res.status(400).json({ error: 'URL is required' });

    const resolved = resolveDownloadDir(dir || '', req.deviceCode);
    if (!resolved || !fs.existsSync(resolved.targetDir)) {
        return res.status(403).json({ error: 'Invalid target directory' });
    }

    // Probe with yt-dlp to get real title/filename — use pageUrl (the actual page) since CDN URLs have no metadata
    let name = filename || '';
    let probedMeta = null;
    const probeUrl = pageUrl || url;
    if (!name || name === 'download.mp4' || /^\d+p\.\w+\.\w+$/i.test(name)) {
        try {
            console.log(`[Extension DL] Probing metadata from page: ${probeUrl}`);
            const probeArgs = ['--no-download', '--dump-json', '--no-warnings', '--no-playlist'];
            probeArgs.push(probeUrl);
            const info = await new Promise((resolve, reject) => {
                const proc = require('child_process').spawn('yt-dlp', probeArgs);
                let stdout = '', stderr = '';
                proc.stdout.on('data', d => stdout += d);
                proc.stderr.on('data', d => stderr += d);
                proc.on('close', (code) => {
                    if (code === 0 && stdout.trim()) {
                        try { resolve(JSON.parse(stdout.trim())); } catch { reject(new Error('Parse failed')); }
                    } else { resolve(null); }
                });
                proc.on('error', () => resolve(null));
                setTimeout(() => { try { proc.kill(); } catch {} resolve(null); }, 15000);
            });
            if (info) {
                const safeTitle = (info.title || '').replace(/[<>:"/\\|?*]+/g, '_').trim();
                if (safeTitle) {
                    const ext = info.ext || 'mp4';
                    name = `${safeTitle}.${ext}`;
                    console.log(`[Extension DL] Probed filename: ${name}`);
                }
                probedMeta = {
                    title: info.title || '',
                    plot: info.description ? info.description.substring(0, 300) : '',
                    year: info.upload_date ? info.upload_date.substring(0, 4) : null,
                    posterUrl: info.thumbnail || null,
                    source: info.extractor_key || 'Extension'
                };
            }
        } catch (e) {
            console.log(`[Extension DL] Probe failed: ${e.message}`);
        }
    }
    if (!name) name = url.split('/').pop().split('?')[0] || 'download.mp4';

    // Avoid filename conflicts
    let targetPath = path.join(resolved.targetDir, name);
    if (fs.existsSync(targetPath)) {
        const ext = path.extname(name);
        const base = path.basename(name, ext);
        let i = 1;
        while (fs.existsSync(targetPath)) {
            targetPath = path.join(resolved.targetDir, `${base} (${i})${ext}`);
            i++;
        }
        name = path.basename(targetPath);
    }

    // Try yt-dlp first (handles YouTube, social media, etc.), fall back to direct HTTP
    const isDirectHttp = /^https?:\/\/.+\.(mp4|mkv|avi|mov|webm|mp3|flac|m4a|wav)(\?|$)/i.test(url);

    const downloadId = crypto.randomBytes(8).toString('hex');
    activeDownloads[downloadId] = {
        name, progress: 0, status: 'starting',
        source: 'Extension', startTime: Date.now(), detail: 'Probed, starting download...'
    };

    if (isDirectHttp) {
        // Direct HTTP download
        let isCancelled = false;
        let request = null;

        function makeRequest(targetUrl) {
            const parsedUrl = new URL(targetUrl);
            const proto = parsedUrl.protocol === 'https:' ? require('https') : require('http');
            const headers = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            };
            if (pageUrl) headers['Referer'] = pageUrl;
            const opts = {
                hostname: parsedUrl.hostname,
                port: parsedUrl.port,
                path: parsedUrl.pathname + parsedUrl.search,
                headers
            };
            console.log(`[Extension DL] Direct HTTP: ${targetUrl}`);
            request = proto.get(opts, (resp) => {
                if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
                    resp.resume();
                    makeRequest(new URL(resp.headers.location, targetUrl).toString());
                    return;
                }
                if (resp.statusCode !== 200) {
                    console.log(`[Extension DL] Direct HTTP failed: ${resp.statusCode}, falling back to yt-dlp`);
                    resp.resume();
                    startYtDlp();
                    return;
                }
                const total = parseInt(resp.headers['content-length'], 10);
                let loaded = 0;
                const writer = fs.createWriteStream(targetPath);
                resp.on('data', chunk => {
                    if (isCancelled) { resp.destroy(); writer.destroy(); return; }
                    loaded += chunk.length;
                    writer.write(chunk);
                    const pct = total ? Math.round((loaded / total) * 100) : 0;
                    activeDownloads[downloadId].progress = pct;
                    activeDownloads[downloadId].status = 'downloading';
                    activeDownloads[downloadId].detail = total ? `${Math.round(loaded/1024/1024)}MB / ${Math.round(total/1024/1024)}MB` : `${Math.round(loaded/1024/1024)}MB`;
                });
                resp.on('end', () => {
                    if (!isCancelled) {
                        writer.end();
                        activeDownloads[downloadId].progress = 100;
                        activeDownloads[downloadId].status = 'complete';
                        activeDownloads[downloadId].detail = 'Download finished.';
                        writeExtMeta(targetPath, probedMeta, resolved.baseDir);
                        setTimeout(() => delete activeDownloads[downloadId], 30000);
                    }
                });
                resp.on('error', e => {
                    writer.destroy();
                    activeDownloads[downloadId].status = 'error';
                    activeDownloads[downloadId].error = e.message;
                });
            }).on('error', e => {
                if (!isCancelled) {
                    console.log(`[Extension DL] Direct HTTP error: ${e.message}, falling back to yt-dlp`);
                    startYtDlp();
                }
            });
        }

        function startYtDlp() {
            if (isCancelled) return;
            // Clean up any partial direct download
            if (fs.existsSync(targetPath)) try { fs.unlinkSync(targetPath); } catch(_) {}
            const { downloadYouTubeItem } = require('../lib/downloads');
            console.log(`[Extension DL] yt-dlp fallback: ${url}${pageUrl ? ' (referer: ' + pageUrl + ')' : ''}`);
            downloadYouTubeItem(
                { url, name, referer: pageUrl },
                targetPath,
                (progress, detail) => {
                    if (activeDownloads[downloadId]) {
                        activeDownloads[downloadId].progress = progress;
                        activeDownloads[downloadId].detail = detail;
                        activeDownloads[downloadId].status = 'downloading';
                    }
                },
                () => {
                    if (activeDownloads[downloadId]) {
                        activeDownloads[downloadId].progress = 100;
                        activeDownloads[downloadId].status = 'complete';
                        activeDownloads[downloadId].detail = 'Download finished.';
                        writeExtMeta(targetPath, probedMeta, resolved.baseDir);
                        setTimeout(() => delete activeDownloads[downloadId], 30000);
                    }
                },
                (err) => {
                    if (activeDownloads[downloadId]) {
                        activeDownloads[downloadId].status = 'error';
                        activeDownloads[downloadId].error = err.message;
                        setTimeout(() => delete activeDownloads[downloadId], 60000);
                    }
                }
            ).then(cancel => {
                if (activeDownloads[downloadId]) activeDownloads[downloadId].cancel = cancel;
            }).catch(e => {
                if (activeDownloads[downloadId]) {
                    activeDownloads[downloadId].status = 'error';
                    activeDownloads[downloadId].error = e.message;
                }
            });
        }

        makeRequest(url);
        activeDownloads[downloadId].cancel = () => {
            isCancelled = true;
            if (request) request.destroy();
            if (fs.existsSync(targetPath)) try { fs.unlinkSync(targetPath); } catch(_) {}
        };
    } else {
        // Use yt-dlp for everything else
        const { downloadYouTubeItem } = require('../lib/downloads');
        console.log(`[Extension DL] yt-dlp: ${url}${pageUrl ? ' (referer: ' + pageUrl + ')' : ''}`);
        try {
            const cancel = await downloadYouTubeItem(
                { url, name, referer: pageUrl },
                targetPath,
                (progress, detail) => {
                    if (activeDownloads[downloadId]) {
                        activeDownloads[downloadId].progress = progress;
                        activeDownloads[downloadId].detail = detail;
                        activeDownloads[downloadId].status = 'downloading';
                    }
                },
                () => {
                    if (activeDownloads[downloadId]) {
                        activeDownloads[downloadId].progress = 100;
                        activeDownloads[downloadId].status = 'complete';
                        activeDownloads[downloadId].detail = 'Download finished.';
                        writeExtMeta(targetPath, probedMeta, resolved.baseDir);
                        setTimeout(() => delete activeDownloads[downloadId], 30000);
                    }
                },
                (err) => {
                    if (activeDownloads[downloadId]) {
                        activeDownloads[downloadId].status = 'error';
                        activeDownloads[downloadId].error = err.message;
                        setTimeout(() => delete activeDownloads[downloadId], 60000);
                    }
                }
            );
            activeDownloads[downloadId].cancel = cancel;
        } catch(e) {
            activeDownloads[downloadId].status = 'error';
            activeDownloads[downloadId].error = e.message;
        }
    }

    res.json({ downloadId });
});

app.post('/api/downloads/clear-finished', (req, res) => {
    Object.keys(activeDownloads).forEach(id => {
        if (['complete', 'error', 'cancelled'].includes(activeDownloads[id].status)) {
            delete activeDownloads[id];
        }
    });
    res.sendStatus(200);
});

};
