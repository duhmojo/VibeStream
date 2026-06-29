const { getThemeCSS, getThemeInitScript } = require('../lib/theme');
const { loadSettings, saveSettings, loadAccess } = require('../lib/settings');
const { VIDEO_DIR, DATA_DIR } = require('../lib/config');
const { getCertInfo, generateCert, certsExist } = require('../lib/tls');
const { scrapers } = require('../lib/scrapers');

module.exports = function(app) {

app.get('/settings', (req, res) => {
    const settings = loadSettings();
    const access = loadAccess();
    const scraperPrefs = settings.scraperPrefs || {};

    let deviceHtml = '';
    access.devices.forEach(d => {
        const isCurrent = d.code === req.deviceCode;
        const regDate = d.registeredAt ? new Date(d.registeredAt).toLocaleDateString() : 'Unknown';
        deviceHtml += `
            <div style="background:var(--bg); padding:15px; border-radius:6px; margin-bottom:10px;">
                <div style="display:flex; justify-content:space-between; align-items:center;">
                    <div>
                        <span style="font-family:monospace; font-size:1.1rem;">Code: <strong>${d.code}</strong> ${isCurrent ? '<span style="color:#10b981; font-size:0.8rem;">(This Device)</span>' : ''}</span>
                        <div style="color:var(--muted); font-size:0.8rem; margin-top:4px;">${d.client || 'Unknown'} &bull; ${d.ip || 'Unknown'} &bull; ${regDate}</div>
                    </div>
                    <div style="display:flex; gap:8px; align-items:center;">
                        <button onclick="revoke('${d.code}')" style="background:#ef4444; border:none; color:white; padding:8px 12px; border-radius:4px; cursor:pointer;">Revoke</button>
                    </div>
                </div>
            </div>
        `;
    });

    res.send(`
        <html lang="en"><head><title>VibeStream Settings</title><link rel="icon" type="image/svg+xml" href="/logo.svg">
        <style>
            ${getThemeCSS()}
            body { background: var(--bg); color: var(--text); font-family: system-ui; padding: 2rem; max-width: 800px; margin: 0 auto; }
            .box { background: var(--card); padding: 30px; border-radius: 12px; margin-bottom: 20px; box-shadow: 0 4px 6px rgba(0,0,0,0.3); }
            h2 { color: var(--accent); margin-top: 0; border-bottom: 1px solid var(--border); padding-bottom: 10px; display: flex; align-items: center; gap: 10px; }
            input { width: 100%; padding: 12px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); margin-bottom: 15px; box-sizing: border-box; }
            .btn { background: #3b82f6; border: none; color: white; padding: 10px 20px; border-radius: 6px; font-weight: bold; cursor: pointer; }
        </style></head>
        <body>
        ${getThemeInitScript(settings.vibe_theme)}
            <div id="settings-toast" style="position:fixed; top:20px; right:20px; background:#10b981; color:white; padding:12px 24px; border-radius:8px; font-weight:bold; transform:translateY(-50px); opacity:0; transition:0.3s; z-index:1000; box-shadow:0 10px 15px -3px rgba(0,0,0,0.5);"></div>
            <a href="/" style="color:var(--folder); text-decoration:none; font-weight:bold; display: inline-block; margin-bottom: 20px;">&larr; Back to Library</a>
            <div class="box">
                <h2>API Configurations</h2>
                <label style="color:var(--muted); display:block; margin-bottom:5px;">TMDB API Key (v3 Auth)</label>
                <input type="text" id="tmdb" value="${settings.TMDB_API_KEY || ''}" placeholder="Enter API Key...">
                <button class="btn" onclick="saveSettings()">Save</button>
            </div>

            <div class="box">
                <h2>Scraper Preferences</h2>
                <p style="color:var(--muted); font-size:0.85rem; margin-top:0;">Choose which metadata scraper to use for each library type. These settings apply globally to all devices.</p>
                ${['movies', 'shows', 'anime', 'anime-movies'].map(type => {
                    const available = scrapers.filter(s => s.types.includes(type));
                    const current = scraperPrefs[type] || 'auto';
                    const label = type === 'anime-movies' ? 'Anime Movies' : type;
                    return `<div style="display:flex; align-items:center; gap:12px; margin-bottom:12px;">
                        <label style="color:var(--text); min-width:80px; text-transform:capitalize; font-weight:bold;">${label}</label>
                        <select id="scraper-pref-${type}" style="flex:1; padding:10px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text);">
                            <option value="auto" ${current === 'auto' ? 'selected' : ''}>Auto (try all in order)</option>
                            ${available.map(s => {
                                const idx = scrapers.indexOf(s);
                                const disabled = s.disabled() ? ' disabled' : '';
                                const sel = current === String(idx) ? ' selected' : '';
                                return `<option value="${idx}"${disabled}${sel}>${s.name}${s.disabled() ? ' (Key Req.)' : ''}</option>`;
                            }).join('')}
                        </select>
                    </div>`;
                }).join('')}
                <button class="btn" onclick="saveScraperPrefs()">Save Scraper Preferences</button>
            </div>

            <div class="box">
                <h2>Remote Upscaler</h2>
                <p style="color:var(--muted); font-size:0.9rem; margin-top:0;">Connect to a GPU-equipped machine running the VibeStream Remote Upscaler for AI video upscaling.</p>
                <div style="background:var(--bg); padding:15px; border-radius:8px; margin-bottom:15px;">
                    <label style="color:var(--muted); display:block; margin-bottom:5px;">Host (e.g. http://192.168.2.10:7800)</label>
                    <input type="text" id="remote-upscaler-host" value="${settings.remote_upscaler_host || ''}" placeholder="http://host:7800">
                    <label style="color:var(--muted); display:block; margin-bottom:5px; margin-top:10px;">Token</label>
                    <input type="text" id="remote-upscaler-token" value="${settings.remote_upscaler_token || ''}" placeholder="Pre-shared token from remote upscaler">
                </div>
                <div style="display:flex; gap:10px; flex-wrap:wrap;">
                    <button class="btn" onclick="saveRemoteUpscaler()">Save</button>
                    <button class="btn" style="background:var(--border); color:var(--text);" onclick="testRemoteUpscaler()">Test Connection</button>
                    <a href="/api/enhance/remote-upscaler-download" class="btn" style="background:var(--border); color:var(--text); text-decoration:none; display:inline-block;">Download Upscaler Bundle</a>
                </div>
                <p id="remote-upscaler-status" style="display:none; font-size:0.85rem; margin-top:10px;"></p>
            </div>

            <div class="box">
                <h2>Library Management</h2>
                <p style="color:var(--muted); font-size:0.9rem; margin-top:0;">Clearing the library deletes all downloaded posters and scraped metadata. It does not delete your video files.</p>
                <button class="btn" style="background:#ef4444;" onclick="clearLibrary()">Clear Library Metadata</button>
            </div>

            <div class="box">
                <h2>TLS Certificate</h2>
                <p style="color:var(--muted); font-size:0.9rem; margin-top:0;">Self-signed certificate for HTTPS. Enter hostnames and IPs (comma-separated) to include in the certificate.</p>
                <div style="background:var(--bg); padding:15px; border-radius:8px; margin-bottom:15px;">
                    <pre style="color:var(--muted); font-size:0.8rem; margin:0; white-space:pre-wrap;">${certsExist() ? (getCertInfo() || 'Certificate exists') : 'No certificate generated yet'}</pre>
                </div>
                <label style="color:var(--muted); display:block; margin-bottom:5px;">Hostnames / IPs (comma-separated)</label>
                <input type="text" id="tls-hosts" value="${settings.TLS_HOSTS || ''}" placeholder="e.g. myserver.local, 192.168.2.2, stream.example.com">
                <button class="btn" onclick="regenCert()">Regenerate Certificate</button>
                <p style="color:var(--muted); font-size:0.8rem; margin-top:10px;">After regenerating, the container must be restarted for the new certificate to take effect.</p>
            </div>

            <div class="box">
                <h2>Storage</h2>
                <div style="font-size:0.85rem; color:var(--muted);">
                    <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border);">
                        <span>Video Library</span>
                        <span style="font-family:monospace; color:var(--text);">${VIDEO_DIR}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border);">
                        <span>App Data</span>
                        <span style="font-family:monospace; color:var(--text);">${DATA_DIR}</span>
                    </div>
                </div>
            </div>

            <div class="box">
                <h2>Authorized Devices</h2>
                ${deviceHtml || '<p style="color:var(--muted);">No registered devices.</p>'}
                <button class="btn" style="margin-top:15px; background:var(--border); color:var(--text);" onclick="clearBrowserData()">Clear Browser Data</button>
                <p style="color:var(--muted); font-size:0.8rem; margin-top:5px;">Clears watch history, resume positions, theme, and quality preferences. Your login session is unaffected.</p>
            </div>
            <script>
                function settingsToast(msg) {
                    const t = document.getElementById('settings-toast');
                    t.innerText = msg;
                    t.style.transform = 'translateY(0)';
                    t.style.opacity = '1';
                    setTimeout(() => { t.style.transform = 'translateY(-50px)'; t.style.opacity = '0'; }, 3000);
                }
                async function saveSettings() {
                    const key = document.getElementById('tmdb').value;
                    await fetch('/api/settings', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ TMDB_API_KEY: key }) });
                    settingsToast('Settings saved');
                }
                async function clearLibrary() {
                    await fetch('/api/meta/clear', { method: 'POST' });
                    settingsToast('Library cleared');
                }
                function clearBrowserData() {
                    localStorage.clear();
                    settingsToast('Browser data cleared');
                }
                async function regenCert() {
                    const hosts = document.getElementById('tls-hosts').value;
                    const res = await fetch('/api/tls/regenerate', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ hosts }) });
                    if (res.ok) {
                        settingsToast('Certificate regenerated. Restart the container to apply.');
                        setTimeout(() => window.location.reload(), 1500);
                    } else {
                        const err = await res.text();
                        settingsToast('Error: ' + err);
                    }
                }
                async function revoke(code) {
                    if (confirm('Revoke device ' + code + '? It will be logged out immediately.')) {
                        await fetch('/api/auth/revoke/' + code, { method: 'POST' });
                        window.location.reload();
                    }
                }
                async function saveScraperPrefs() {
                    const prefs = {};
                    ['movies', 'shows', 'anime', 'anime-movies'].forEach(type => {
                        prefs[type] = document.getElementById('scraper-pref-' + type).value;
                    });
                    await fetch('/api/settings/scrapers', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(prefs) });
                    settingsToast('Scraper preferences saved');
                }
                async function saveRemoteUpscaler() {
                    const host = document.getElementById('remote-upscaler-host').value.trim();
                    const token = document.getElementById('remote-upscaler-token').value.trim();
                    await fetch('/api/settings', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ remote_upscaler_host: host, remote_upscaler_token: token }) });
                    settingsToast('Remote upscaler settings saved');
                }
                async function testRemoteUpscaler() {
                    const host = document.getElementById('remote-upscaler-host').value.trim();
                    const token = document.getElementById('remote-upscaler-token').value.trim();
                    const status = document.getElementById('remote-upscaler-status');
                    status.style.display = 'block';
                    status.style.color = 'var(--muted)';
                    status.textContent = 'Testing connection...';
                    try {
                        const res = await fetch(host + '/status', { headers: { 'x-upscale-token': token } });
                        if (res.ok) {
                            const data = await res.json();
                            status.style.color = '#10b981';
                            status.textContent = 'Connected! ' + (data.realesrgan ? 'Real-ESRGAN available' : 'Real-ESRGAN not found on remote');
                        } else {
                            status.style.color = '#ef4444';
                            status.textContent = 'Connection failed: HTTP ' + res.status;
                        }
                    } catch (e) {
                        status.style.color = '#ef4444';
                        status.textContent = 'Connection failed: ' + e.message;
                    }
                }
            </script>
        </body></html>
    `);
});

app.post('/api/settings', (req, res) => {
    const settings = loadSettings();
    if (req.body.TMDB_API_KEY !== undefined) settings.TMDB_API_KEY = req.body.TMDB_API_KEY;
    if (req.body.remote_upscaler_host !== undefined) settings.remote_upscaler_host = req.body.remote_upscaler_host;
    if (req.body.remote_upscaler_token !== undefined) settings.remote_upscaler_token = req.body.remote_upscaler_token;
    saveSettings(settings);
    res.sendStatus(200);
});

app.post('/api/settings/scrapers', (req, res) => {
    const settings = loadSettings();
    settings.scraperPrefs = req.body || {};
    saveSettings(settings);
    res.sendStatus(200);
});

app.post('/api/settings/prefs', (req, res) => {
    const settings = loadSettings();
    if (req.body.quality !== undefined) settings.stream_quality = req.body.quality;
    if (req.body.theme !== undefined) settings.vibe_theme = req.body.theme;
    saveSettings(settings);
    res.sendStatus(200);
});

app.get('/api/settings/prefs', (req, res) => {
    const settings = loadSettings();
    res.json({ quality: settings.stream_quality || 'native', theme: settings.vibe_theme || 'dark' });
});

app.post('/api/tls/regenerate', (req, res) => {
    try {
        const hostsRaw = (req.body.hosts || '').trim();
        const hosts = hostsRaw ? hostsRaw.split(',').map(h => h.trim()).filter(Boolean) : [];
        generateCert(hosts);
        // Save hosts to settings so they persist and pre-fill the UI
        const settings = loadSettings();
        settings.TLS_HOSTS = hostsRaw;
        saveSettings(settings);
        res.json({ message: 'Certificate regenerated. Restart the container to apply.' });
    } catch (e) {
        res.status(500).send(e.message);
    }
});

};
