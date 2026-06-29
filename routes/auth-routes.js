const crypto = require('crypto');
const { getThemeCSS, getThemeInitScript, getLogoSVG } = require('../lib/theme');
const { pendingLogins, signJWT } = require('../lib/auth');
const { loadSettings, loadAccess, saveAccess, generateStreamSecret, streamTokenFromSecret } = require('../lib/settings');
const { startupErrors } = require('../lib/config');

module.exports = function(app) {

// JSON device registration for native apps
app.get('/api/auth/register', (req, res) => {
    const code = crypto.randomBytes(2).toString('hex').toUpperCase();
    const pin = Math.floor(1000 + Math.random() * 9000).toString();
    pendingLogins[code] = { pin, exp: Date.now() + 300000 };

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const agent = req.headers['user-agent'] || 'Unknown Agent';

    console.log(`\n=========================================`);
    console.log(`🚨 NEW DEVICE REGISTRATION REQUEST 🚨`);
    console.log(`🌐 IP          : ${ip}`);
    console.log(`🖥️  Client      : ${agent}`);
    console.log(`💻 Device Code : ${code}`);
    console.log(`🔑 Enter PIN   : ${pin}`);
    console.log(`=========================================\n`);

    res.json({ code });
});

app.get('/login', (req, res) => {
    const code = crypto.randomBytes(2).toString('hex').toUpperCase();
    const pin = Math.floor(1000 + Math.random() * 9000).toString();
    pendingLogins[code] = { pin, exp: Date.now() + 300000 };

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const agent = req.headers['user-agent'] || 'Unknown Agent';

    console.log(`\n=========================================`);
    console.log(`🚨 NEW DEVICE REGISTRATION REQUEST 🚨`);
    console.log(`🌐 IP          : ${ip}`);
    console.log(`🖥️  Client      : ${agent}`);
    console.log(`💻 Device Code : ${code}`);
    console.log(`🔑 Enter PIN   : ${pin}`);
    console.log(`=========================================\n`);

    res.send(`
        <html lang="en"><head><title>VibeStream Login</title><link rel="icon" type="image/svg+xml" href="/logo.svg">
        <style>
            ${getThemeCSS()}
            body { background: var(--bg); color: var(--text); font-family: system-ui; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
            .box { background: var(--card); padding: 40px; border-radius: 12px; text-align: center; border: 1px solid var(--border); box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
            h2 { color: var(--text); margin-top: 15px; display: flex; align-items: center; justify-content: center; gap: 10px;}
            .code { font-size: 2.5rem; letter-spacing: 8px; font-weight: bold; background: var(--bg); padding: 15px; border-radius: 6px; margin: 20px 0; color: #10b981;}
            input { font-size: 1.5rem; text-align: center; letter-spacing: 5px; width: 150px; padding: 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); outline: none; }
            button { margin-top: 20px; width: 100%; padding: 12px; border-radius: 6px; border: none; background: #3b82f6; color: white; font-size: 1.1rem; cursor: pointer; font-weight: bold; }
        </style></head>
        <body>
        ${getThemeInitScript(loadSettings().vibe_theme)}
            <div class="box">
                ${getLogoSVG(60)}
                ${startupErrors.length ? `
                <div style="background:#1c1017; border:1px solid #ef4444; border-radius:8px; padding:15px; margin:15px 0; text-align:left;">
                    <p style="color:#ef4444; font-weight:bold; margin:0 0 8px 0;">Configuration Errors</p>
                    ${startupErrors.map(e => `<p style="color:#fca5a5; margin:4px 0; font-size:0.85rem; font-family:monospace;">${e}</p>`).join('')}
                </div>
                ` : ''}
                <h2>Device Registration</h2>
                <p>Your Device Code is:</p>
                <div class="code">${code}</div>
                <p style="color:var(--muted); font-size:0.9rem;">Check the Node.js console for the 4-digit PIN.</p>
                <input type="text" id="pin" maxlength="4" placeholder="PIN" autofocus>
                <input type="text" id="device-name" placeholder="Device Name (e.g. Living Room TV)" style="font-size:1rem; letter-spacing:normal; width:100%; margin-top:15px; box-sizing:border-box;">
                <button onclick="verify()">Connect Device</button>
                <p id="err" style="color:#ef4444; display:none; margin-top:15px; font-weight:bold;">Incorrect PIN.</p>
            </div>
            <script>
                async function verify() {
                    const pin = document.getElementById('pin').value;
                    const clientName = document.getElementById('device-name').value.trim();
                    const res = await fetch('/api/auth/verify', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ code: '${code}', pin, clientName })
                    });
                    if (res.ok) window.location.href = '/';
                    else document.getElementById('err').style.display = 'block';
                }
                document.getElementById('pin').addEventListener('keypress', function (e) {
                    if (e.key === 'Enter') document.getElementById('device-name').focus();
                });
                document.getElementById('device-name').addEventListener('keypress', function (e) {
                    if (e.key === 'Enter') verify();
                });
            </script>
        </body></html>
    `);
});

app.post('/api/auth/verify', (req, res) => {
    const { code, pin, clientName } = req.body;
    const record = pendingLogins[code];
    if (record && record.pin === pin && Date.now() < record.exp) {
        delete pendingLogins[code];
        const access = loadAccess();
        if (!access.devices.some(d => d.code === code)) {
            const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
            const ua = req.headers['user-agent'] || 'Unknown';
            // Use provided name, or fall back to user-agent detection
            let client = clientName || '';
            if (!client) {
                if (/VibeStream/.test(ua)) {
                    const m = ua.match(/VibeStream\/([\d.]+)\s*\(([^)]+)\)/);
                    client = m ? `VibeStream ${m[2]}` : 'VibeStream App';
                } else if (/Safari/.test(ua) && /AppleWebKit/.test(ua) && !/Chrome/.test(ua)) {
                    client = /iPad|iPhone/.test(ua) ? 'Safari (iOS)' : 'Safari';
                } else if (/Chrome/.test(ua)) client = 'Chrome';
                else if (/Firefox/.test(ua)) client = 'Firefox';
                else if (/Edge/.test(ua)) client = 'Edge';
                else client = ua.substring(0, 50);
            }

            const streamSecret = generateStreamSecret();
            access.devices.push({ code, client, ip, registeredAt: new Date().toISOString(), streamSecret });
            saveAccess(access);
        }
        const settings = loadSettings();
        const token = signJWT({ deviceCode: code }, settings.JWT_SECRET);
        const device = access.devices.find(d => d.code === code);
        const streamToken = device ? streamTokenFromSecret(device.streamSecret) : null;
        const secure = req.secure ? '; Secure' : '';
        res.setHeader('Set-Cookie', `token=${token}; Max-Age=315360000; Path=/; HttpOnly${secure}`);
        res.json({ token, streamToken });
    } else {
        res.status(401).send('Invalid');
    }
});

// Extension registration — POST { code, pin, name } → returns { token }
app.post('/api/auth/extension', (req, res) => {
    const { code, pin, name } = req.body;
    const record = pendingLogins[code];
    if (!record || record.pin !== pin || Date.now() >= record.exp) {
        return res.status(401).json({ error: 'Invalid code or PIN' });
    }
    delete pendingLogins[code];
    const access = loadAccess();
    if (!access.devices.some(d => d.code === code)) {
        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
        const streamSecret = generateStreamSecret();
        access.devices.push({ code, client: name || 'VibeStream Extension', ip, registeredAt: new Date().toISOString(), streamSecret, isExtension: true });
        saveAccess(access);
    }
    const settings = loadSettings();
    const token = signJWT({ deviceCode: code }, settings.JWT_SECRET);
    res.json({ token, deviceCode: code });
});

// Get stream token for the current device (used by player for cast URLs)
app.get('/api/auth/stream-token', (req, res) => {
    if (!req.deviceCode) return res.status(401).send('Unauthorized');
    const access = loadAccess();
    const device = access.devices.find(d => d.code === req.deviceCode);
    if (!device || !device.streamSecret) return res.status(404).send('No stream token');
    res.json({ streamToken: streamTokenFromSecret(device.streamSecret) });
});

app.post('/api/auth/revoke/:code', (req, res) => {
    const access = loadAccess();
    access.devices = access.devices.filter(d => d.code !== req.params.code);
    saveAccess(access);
    res.sendStatus(200);
});

};
