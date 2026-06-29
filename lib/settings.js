const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('./config');

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const ACCESS_FILE = path.join(DATA_DIR, 'access.json');

function loadSettings() {
    if (fs.existsSync(SETTINGS_FILE)) return JSON.parse(fs.readFileSync(SETTINGS_FILE));
    // Set a TMDB API key via the TMDB_API_KEY env var or in the web UI at /settings.
    const TMDB_API_KEY = process.env.TMDB_API_KEY || "";

    return { TMDB_API_KEY, JWT_SECRET: crypto.randomBytes(32).toString('hex') };
}

function saveSettings(data) { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2)); }
if (!fs.existsSync(SETTINGS_FILE)) saveSettings(loadSettings());

function generateStreamSecret() {
    return crypto.randomBytes(32).toString('hex');
}

function streamTokenFromSecret(secret) {
    return crypto.createHash('sha256').update(secret).digest('hex');
}

function loadAccess() {
    if (fs.existsSync(ACCESS_FILE)) {
        const data = JSON.parse(fs.readFileSync(ACCESS_FILE));
        // Migrate old string[] format to object[] format
        if (data.devices && data.devices.length > 0 && typeof data.devices[0] === 'string') {
            data.devices = data.devices.map(code => ({ code, client: 'Unknown', ip: 'Unknown', registeredAt: null }));
        }
        // Migrate: add streamSecret to devices that don't have one
        let migrated = false;
        for (const d of data.devices || []) {
            if (!d.streamSecret) {
                d.streamSecret = generateStreamSecret();
                migrated = true;
            }
        }
        if (migrated) saveAccess(data);
        return data;
    }
    return { devices: [] };
}
function saveAccess(data) { fs.writeFileSync(ACCESS_FILE, JSON.stringify(data, null, 2)); }

// Helper: check if device code is authorized
function isDeviceAuthorized(access, code) {
    return access.devices.some(d => d.code === code);
}

module.exports = { loadSettings, saveSettings, loadAccess, saveAccess, isDeviceAuthorized, generateStreamSecret, streamTokenFromSecret };
