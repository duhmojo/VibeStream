const path = require('path');
const fs = require('fs');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const VIDEO_DIR = path.resolve(process.env.VIDEO_DIR || path.join(__dirname, '..', 'videos'));
const META_DIR = path.join(VIDEO_DIR, '.metadata');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', '.appdata'));
const SUPPORTED_EXT = ['.mkv', '.mp4', '.avi', '.mov'];

// Validate and create directories — track errors instead of crashing
const startupErrors = [];

function ensureDir(label, dirPath, create = false) {
    try {
        if (!fs.existsSync(dirPath)) {
            if (create) {
                fs.mkdirSync(dirPath, { recursive: true });
            } else {
                startupErrors.push(`${label} does not exist: ${dirPath}`);
                return;
            }
        }
        fs.accessSync(dirPath, fs.constants.W_OK);
    } catch (e) {
        if (e.code === 'EACCES' || e.code === 'EROFS') {
            startupErrors.push(`${label} is not writable: ${dirPath}`);
        } else {
            startupErrors.push(`${label} error: ${e.message}`);
        }
    }
}

ensureDir('DATA_DIR', DATA_DIR, true);
ensureDir('VIDEO_DIR', VIDEO_DIR);
if (!startupErrors.some(e => e.startsWith('VIDEO_DIR'))) {
    ensureDir('META_DIR', META_DIR, true);
}

// Resolve file path from relative path
function resolveVideoPath(relPath) {
    const resolved = path.resolve(VIDEO_DIR, relPath);
    if (!resolved.startsWith(VIDEO_DIR)) return null;
    return resolved;
}

if (startupErrors.length) {
    console.error('=== STARTUP CONFIGURATION ERRORS ===');
    startupErrors.forEach(e => console.error(`  - ${e}`));
    console.error('====================================');
}

module.exports = { VIDEO_DIR, META_DIR, DATA_DIR, SUPPORTED_EXT, PORT, resolveVideoPath, startupErrors };
