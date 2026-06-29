const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { getThemeCSS, getThemeInitScript, getLogoSVG } = require('../lib/theme');
const { loadSettings } = require('../lib/settings');

// Build a zip from the extension directory on-the-fly (no external deps)
function buildExtensionZip() {
    const extDir = path.join(__dirname, '..', 'extension');
    const files = [
        'manifest.json', 'popup.html', 'popup.js', 'background.js', 'content.js',
        'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png'
    ];

    const entries = [];
    for (const f of files) {
        const full = path.join(extDir, f);
        if (!fs.existsSync(full)) continue;
        entries.push({ name: f, data: fs.readFileSync(full) });
    }

    // Minimal ZIP archive
    const localHeaders = [];
    const centralHeaders = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBytes = Buffer.from(entry.name, 'utf8');
        const compressed = zlib.deflateRawSync(entry.data);
        const crc = crc32(entry.data);

        // Local file header
        const local = Buffer.alloc(30 + nameBytes.length);
        local.writeUInt32LE(0x04034b50, 0);   // sig
        local.writeUInt16LE(20, 4);            // version needed
        local.writeUInt16LE(0, 6);             // flags
        local.writeUInt16LE(8, 8);             // method: deflate
        local.writeUInt16LE(0, 10);            // mod time
        local.writeUInt16LE(0, 12);            // mod date
        local.writeUInt32LE(crc, 14);          // crc32
        local.writeUInt32LE(compressed.length, 18); // compressed size
        local.writeUInt32LE(entry.data.length, 22); // uncompressed size
        local.writeUInt16LE(nameBytes.length, 26);  // name length
        local.writeUInt16LE(0, 28);            // extra length
        nameBytes.copy(local, 30);

        localHeaders.push(Buffer.concat([local, compressed]));

        // Central directory header
        const central = Buffer.alloc(46 + nameBytes.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);          // version made by
        central.writeUInt16LE(20, 6);          // version needed
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(8, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(compressed.length, 20);
        central.writeUInt32LE(entry.data.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBytes.copy(central, 46);

        centralHeaders.push(central);
        offset += local.length + compressed.length;
    }

    const centralDir = Buffer.concat(centralHeaders);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localHeaders, centralDir, eocd]);
}

function crc32(buf) {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c;
    }
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

module.exports = function(app) {

// Serve the extension zip — built on-the-fly from source files
app.get('/extension/vibestream-extension.zip', (req, res) => {
    try {
        const zip = buildExtensionZip();
        res.set('Content-Type', 'application/zip');
        res.set('Content-Disposition', 'attachment; filename="vibestream-extension.zip"');
        res.send(zip);
    } catch (e) {
        res.status(500).send('Failed to build extension: ' + e.message);
    }
});

// Extension install page
app.get('/extension', (req, res) => {
    const settings = loadSettings();
    res.send(`
        <html lang="en"><head><title>VibeStream Extension</title><link rel="icon" type="image/svg+xml" href="/logo.svg">
        <style>
            ${getThemeCSS()}
            body { background: var(--bg); color: var(--text); font-family: system-ui; padding: 2rem; max-width: 700px; margin: 0 auto; }
            .box { background: var(--card); padding: 30px; border-radius: 12px; margin-bottom: 20px; border: 1px solid var(--border); box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
            h1 { color: var(--accent); margin-top: 0; display: flex; align-items: center; gap: 12px; }
            h2 { color: var(--accent); font-size: 1.1rem; margin-top: 20px; }
            .steps { counter-reset: step; padding: 0; list-style: none; }
            .steps li { counter-increment: step; padding: 12px 0 12px 40px; position: relative; border-left: 2px solid var(--border); margin-left: 12px; }
            .steps li:last-child { border-left: none; }
            .steps li::before { content: counter(step); position: absolute; left: -13px; top: 10px; width: 24px; height: 24px; background: var(--accent); color: white; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 13px; font-weight: bold; }
            .btn { display: inline-block; padding: 12px 24px; background: var(--accent); color: white; border: none; border-radius: 8px; font-size: 1rem; font-weight: 600; cursor: pointer; text-decoration: none; margin: 10px 0; }
            .btn:hover { filter: brightness(1.1); }
            code { background: var(--bg); padding: 2px 6px; border-radius: 4px; font-size: 0.9em; }
            .note { background: rgba(59,130,246,0.1); border: 1px solid rgba(59,130,246,0.3); padding: 12px; border-radius: 8px; font-size: 0.9rem; margin-top: 12px; }
            .copy-box { display: flex; align-items: center; gap: 8px; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; margin-top: 8px; }
            .copy-box .url { flex: 1; font-family: monospace; font-size: 0.95rem; color: var(--accent); word-break: break-all; }
            .copy-btn { background: var(--accent); border: none; color: white; padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 0.85rem; font-weight: 600; white-space: nowrap; }
            .copy-btn:hover { filter: brightness(1.1); }
            .chrome-link { background: var(--bg); border: 1px solid var(--border); padding: 4px 10px; border-radius: 4px; font-family: monospace; font-size: 0.85rem; color: var(--accent); cursor: pointer; display: inline-block; }
            .chrome-link:hover { border-color: var(--accent); }
        </style></head>
        <body>
        ${getThemeInitScript(settings.vibe_theme)}
            <a href="/" style="color:var(--folder); text-decoration:none; font-weight:bold; display: inline-block; margin-bottom: 20px;">&larr; Back to Library</a>
            <div class="box">
                <h1>${getLogoSVG(36)} VibeStream Extension</h1>
                <p>Send videos from any webpage directly to your VibeStream server for download.</p>

                <h2>Features</h2>
                <ul style="line-height: 1.8; color: var(--muted);">
                    <li>Detects downloadable videos on any page</li>
                    <li>Finds YouTube videos, direct video links, and embedded players</li>
                    <li>Badge shows video count on current page</li>
                    <li>Browse server folders to choose download destination</li>
                    <li>Track download progress from the extension</li>
                </ul>

                <h2>Install (Chrome / Edge / Brave)</h2>
                <ol class="steps">
                    <li>Download the extension zip<br><a class="btn" href="/extension/vibestream-extension.zip">Download Extension</a></li>
                    <li>Unzip the downloaded file to a folder on your computer</li>
                    <li>Open extensions in your browser<br><span class="chrome-link" onclick="copyText('chrome://extensions', this)" title="Click to copy">chrome://extensions</span> <span style="font-size:0.8rem; color:var(--muted);">(click to copy, then paste in address bar)</span></li>
                    <li>Enable <strong>Developer mode</strong> (toggle in top-right)</li>
                    <li>Click <strong>Load unpacked</strong> and select the unzipped folder</li>
                    <li>Click the VibeStream extension icon and enter your server URL:
                        <div class="copy-box">
                            <span class="url" id="server-url">${req.protocol}://${req.get('host')}</span>
                            <button class="copy-btn" onclick="copyUrl(this)">Copy</button>
                        </div>
                    </li>
                    <li>Follow the PIN setup &mdash; check your server console for the PIN code</li>
                    <li><strong>Pin the extension:</strong> Click the puzzle piece icon in Chrome's toolbar, then click the pin icon next to VibeStream so it stays visible</li>
                </ol>

                <h2>Tips</h2>
                <ul style="line-height: 1.8; color: var(--muted);">
                    <li><strong>Update:</strong> Re-download the zip above, extract over the same folder, then click the reload icon on VibeStream in <span class="chrome-link" onclick="copyText('chrome://extensions', this)" title="Click to copy">chrome://extensions</span></li>
                    <li><strong>Incognito mode:</strong> Go to <span class="chrome-link" onclick="copyText('chrome://extensions', this)" title="Click to copy">chrome://extensions</span> &rarr; VibeStream &rarr; Details &rarr; enable <em>Allow in Incognito</em></li>
                </ul>
            </div>
            <script>
                function copyUrl(btn) {
                    const url = document.getElementById('server-url').textContent;
                    navigator.clipboard.writeText(url).then(() => {
                        btn.textContent = 'Copied!';
                        setTimeout(() => btn.textContent = 'Copy', 2000);
                    });
                }
                function copyText(text, el) {
                    navigator.clipboard.writeText(text).then(() => {
                        const orig = el.textContent;
                        el.textContent = 'Copied!';
                        setTimeout(() => el.textContent = orig, 2000);
                    });
                }
            </script>
        </body></html>
    `);
});

};
