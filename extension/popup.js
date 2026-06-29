// VibeStream Extension — Popup Logic

const $ = id => document.getElementById(id);

let serverUrl = '';
let authToken = '';
let selectedVideos = new Set();
let videoData = {}; // url -> { title, source, pageUrl }
let recentFolders = [];
let currentFolder = '';
let pollInterval = null;

// --- Storage helpers ---
async function loadConfig() {
    const data = await chrome.storage.local.get(['serverUrl', 'authToken', 'recentFolders']);
    serverUrl = data.serverUrl || '';
    authToken = data.authToken || '';
    recentFolders = data.recentFolders || [];
}

async function saveConfig() {
    await chrome.storage.local.set({ serverUrl, authToken });
}

// --- API helper ---
async function api(path, opts = {}) {
    const url = serverUrl.replace(/\/+$/, '') + path;
    const headers = { ...opts.headers };
    if (authToken) headers['Authorization'] = 'Bearer ' + authToken;
    if (opts.body && typeof opts.body === 'object') {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, { ...opts, headers });
    if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || res.statusText);
    }
    return res.json();
}

// --- View management ---
function showView(name) {
    $('view-setup').style.display = name === 'setup' ? '' : 'none';
    $('view-main').style.display = name === 'main' ? '' : 'none';
    $('view-settings').style.display = name === 'settings' ? '' : 'none';
}

// --- Init ---
document.addEventListener('DOMContentLoaded', async () => {
    await loadConfig();

    if (serverUrl && authToken) {
        // Verify connection
        try {
            await api('/api/downloads/status');
            enterMainView();
        } catch {
            showView('setup');
            $('setup-url').value = serverUrl;
        }
    } else {
        showView('setup');
        if (serverUrl) $('setup-url').value = serverUrl;
    }

    // --- Setup flow ---
    $('setup-connect').addEventListener('click', startSetup);
    $('setup-pin').addEventListener('input', onPinInput);

    // --- Tabs ---
    document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', () => {
            document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
            document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            $('tab-' + tab.dataset.tab).classList.add('active');
        });
    });

    // --- Settings ---
    $('settings-toggle').addEventListener('click', () => {
        $('settings-url').value = serverUrl;
        showView('settings');
    });
    $('settings-back').addEventListener('click', () => showView('main'));
    $('settings-save').addEventListener('click', async () => {
        serverUrl = $('settings-url').value.trim().replace(/\/+$/, '');
        await saveConfig();
        showView('main');
    });
    $('settings-disconnect').addEventListener('click', async () => {
        authToken = '';
        await saveConfig();
        stopPolling();
        showView('setup');
        $('setup-url').value = serverUrl;
        resetSetupUI();
    });

    // --- Download button ---
    $('download-btn').addEventListener('click', startDownloads);

    // --- Folder nav ---
    $('folder-open').addEventListener('click', () => {
        const sel = $('folder-select');
        if (sel.value) {
            if (sel.value.startsWith('/')) {
                // Recent folder — jump directly
                currentFolder = sel.value.substring(1);
            } else {
                currentFolder = currentFolder ? currentFolder + '/' + sel.value : sel.value;
            }
            loadFolders();
        }
    });
    $('folder-back').addEventListener('click', () => {
        const parts = currentFolder.split('/');
        parts.pop();
        currentFolder = parts.join('/');
        loadFolders();
    });
});

// --- Setup ---
let setupCode = '';

function resetSetupUI() {
    $('setup-code').style.display = 'none';
    $('setup-pin').style.display = 'none';
    $('setup-pin-label').style.display = 'none';
    $('setup-pin').value = '';
    $('setup-connect').textContent = 'Connect';
    $('setup-connect').disabled = false;
    $('setup-error').style.display = 'none';
    setupCode = '';
}

async function startSetup() {
    const url = $('setup-url').value.trim().replace(/\/+$/, '');
    if (!url) return showSetupError('Enter a server URL');

    serverUrl = url;
    $('setup-connect').disabled = true;
    $('setup-connect').textContent = 'Connecting...';
    $('setup-error').style.display = 'none';

    try {
        const data = await api('/api/auth/register');
        setupCode = data.code;
        $('setup-code').textContent = data.code;
        $('setup-code').style.display = '';
        $('setup-pin-label').style.display = '';
        $('setup-pin').style.display = '';
        $('setup-pin').focus();
        $('setup-connect').textContent = 'Waiting for PIN...';
    } catch (e) {
        showSetupError('Could not connect: ' + e.message);
        $('setup-connect').disabled = false;
        $('setup-connect').textContent = 'Connect';
    }
}

async function onPinInput() {
    const pin = $('setup-pin').value.trim();
    if (pin.length !== 4) return;

    $('setup-connect').textContent = 'Verifying...';
    try {
        const data = await api('/api/auth/extension', {
            method: 'POST',
            body: { code: setupCode, pin, name: 'VibeStream Extension' }
        });
        authToken = data.token;
        await saveConfig();
        enterMainView();
    } catch (e) {
        showSetupError('Invalid PIN or code expired');
        $('setup-pin').value = '';
        $('setup-pin').focus();
        $('setup-connect').textContent = 'Waiting for PIN...';
    }
}

function showSetupError(msg) {
    $('setup-error').textContent = msg;
    $('setup-error').style.display = '';
}

// --- Main view ---
function enterMainView() {
    showView('main');
    $('server-url-display').textContent = serverUrl.replace(/^https?:\/\//, '');
    loadVideos();
    loadFolders();
    startPolling();
}

// --- Videos ---
async function loadVideos() {
    const list = $('video-list');
    list.innerHTML = '<div class="empty">Scanning page...</div>';
    selectedVideos.clear();
    videoData = {};
    updateDownloadBtn();

    chrome.runtime.sendMessage({ type: 'getVideos' }, (response) => {
        const videos = response?.videos || [];
        videos.forEach(v => { videoData[v.url] = v; });
        if (videos.length === 0) {
            list.innerHTML = '<div class="empty">No downloadable videos found on this page</div>';
            $('folder-section').style.display = 'none';
            return;
        }

        list.innerHTML = videos.map((v, i) => `
            <div class="video-item" data-idx="${i}" data-url="${escapeAttr(v.url)}">
                <div class="vi-check"></div>
                <div class="vi-info">
                    <div class="vi-title">${escapeHtml(v.title)}</div>
                    <div class="vi-source">${escapeHtml(v.detail || v.source)}</div>
                </div>
            </div>
        `).join('');

        $('folder-section').style.display = '';

        list.querySelectorAll('.video-item').forEach(item => {
            item.addEventListener('click', () => {
                const url = item.dataset.url;
                if (selectedVideos.has(url)) {
                    selectedVideos.delete(url);
                    item.classList.remove('selected');
                } else {
                    selectedVideos.add(url);
                    item.classList.add('selected');
                }
                updateDownloadBtn();
            });
        });
    });
}

function updateDownloadBtn() {
    const btn = $('download-btn');
    const count = selectedVideos.size;
    btn.disabled = count === 0;
    btn.textContent = count > 0 ? `Download Selected (${count})` : 'Download Selected';
}

// --- Folders ---
async function loadFolders() {
    const select = $('folder-select');
    const back = $('folder-back');
    const display = $('folder-display');

    select.innerHTML = '<option value="">Loading...</option>';
    display.textContent = '/' + currentFolder;
    back.style.display = currentFolder ? '' : 'none';

    try {
        const data = await api('/api/folders?dir=' + encodeURIComponent(currentFolder));
        const folders = data.folders || [];
        let html = '<option value="">-- select subfolder --</option>';
        if (folders.length > 0) {
            html += folders.map(f => `<option value="${escapeAttr(f)}">${escapeHtml(f)}</option>`).join('');
        }
        // Add recent folders at root level
        if (!currentFolder && recentFolders.length > 0) {
            html += '<option disabled>───────────</option>';
            for (const rf of recentFolders) {
                if (!folders.includes(rf) && rf.includes('/')) {
                    html += `<option value="/${escapeAttr(rf)}">/${escapeHtml(rf)}</option>`;
                }
            }
        }
        select.innerHTML = html;
    } catch {
        select.innerHTML = '<option value="">(error loading)</option>';
    }
}

async function saveRecentFolder(folder) {
    if (!folder) return;
    recentFolders = recentFolders.filter(f => f !== folder);
    recentFolders.unshift(folder);
    if (recentFolders.length > 10) recentFolders = recentFolders.slice(0, 10);
    await chrome.storage.local.set({ recentFolders });
}

// --- Downloads ---
async function startDownloads() {
    if (selectedVideos.size === 0) return;
    const btn = $('download-btn');
    btn.disabled = true;
    btn.textContent = 'Starting...';

    const urls = Array.from(selectedVideos);

    let started = 0;
    for (const url of urls) {
        try {
            const vd = videoData[url] || {};
            const filename = guessFilename(url, vd.title || '');
            await api('/api/downloads/url', {
                method: 'POST',
                body: { url, dir: currentFolder, filename, pageUrl: vd.pageUrl || '' }
            });
            started++;
        } catch (e) {
            console.error('Download failed for', url, e);
        }
    }

    if (currentFolder) saveRecentFolder(currentFolder);

    selectedVideos.clear();
    document.querySelectorAll('.video-item.selected').forEach(v => v.classList.remove('selected'));
    updateDownloadBtn();

    // Switch to downloads tab
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
    document.querySelector('[data-tab="downloads"]').classList.add('active');
    $('tab-downloads').classList.add('active');

    btn.textContent = `Started ${started} download${started !== 1 ? 's' : ''}`;
    setTimeout(() => updateDownloadBtn(), 2000);
}

function guessFilename(url, title) {
    // For direct video URLs, use the filename from URL
    try {
        const pathname = new URL(url).pathname;
        const urlName = decodeURIComponent(pathname.split('/').pop());
        if (urlName && /\.(mp4|mkv|avi|mov|webm|m4v|wmv|flv|mpg|mpeg|ts)$/i.test(urlName)) {
            return urlName;
        }
    } catch {}
    // For YouTube etc, let the server figure it out
    return '';
}

// --- Download status polling ---
function startPolling() {
    stopPolling();
    refreshDownloads();
    pollInterval = setInterval(refreshDownloads, 3000);
}

function stopPolling() {
    if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
    }
}

async function refreshDownloads() {
    try {
        const data = await api('/api/downloads/status');
        renderDownloads(data);
    } catch {
        // Connection lost
    }
}

function renderDownloads(data) {
    const container = $('downloads-list');
    const ids = Object.keys(data);

    if (ids.length === 0) {
        container.innerHTML = '<div class="empty">No active downloads</div>';
        return;
    }

    container.innerHTML = ids.map(id => {
        const dl = data[id];
        const pct = dl.progress || 0;
        const statusColor = {
            downloading: '#3b82f6', complete: '#10b981',
            error: '#ef4444', cancelled: '#64748b',
            queued: '#a855f7', starting: '#f59e0b'
        }[dl.status] || '#64748b';

        return `
            <div class="dl-item">
                <div class="dl-name">${escapeHtml(dl.name)}</div>
                <div class="dl-bar"><div class="dl-bar-fill" style="width:${pct}%; background:${statusColor}"></div></div>
                <div class="dl-detail">
                    <span>${escapeHtml(dl.detail || dl.status)}</span>
                    <span>${pct}%</span>
                </div>
            </div>
        `;
    }).join('');
}

// --- Helpers ---
function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

function escapeAttr(str) {
    return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
