const fs = require('fs');
const path = require('path');
const { META_DIR, SUPPORTED_EXT } = require('./config');
const { getMetadata } = require('./ffmpeg');

// In-memory cache: safeId -> { mtime, size, ffprobe, scrapedAt }
const fileCache = new Map();
// Directory count cache: dirPath -> { dirs, files, mtime }
const dirCountCache = new Map();

const PROBE_EXT = '.probe';

function getProbeCache(safeId) {
    const probePath = path.join(META_DIR, `${safeId}${PROBE_EXT}`);
    try {
        if (fs.existsSync(probePath)) {
            return JSON.parse(fs.readFileSync(probePath, 'utf-8'));
        }
    } catch {}
    return null;
}

function saveProbeCache(safeId, data) {
    const probePath = path.join(META_DIR, `${safeId}${PROBE_EXT}`);
    try {
        fs.writeFileSync(probePath, JSON.stringify(data));
    } catch {}
}

// Get file info with caching (stat + ffprobe)
// Returns cached data immediately if available, or fetches and caches
async function getFileInfo(filePath, safeId) {
    let stat;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return null;
    }

    // Check memory cache first
    const cached = fileCache.get(safeId);
    if (cached && cached.mtime === stat.mtimeMs) {
        return cached;
    }

    // Check disk cache for ffprobe
    let ffprobe = null;
    const diskProbe = getProbeCache(safeId);
    if (diskProbe && diskProbe.mtime === stat.mtimeMs) {
        ffprobe = diskProbe.ffprobe;
    } else {
        // Run ffprobe and cache to disk
        ffprobe = await getMetadata(filePath);
        saveProbeCache(safeId, { mtime: stat.mtimeMs, ffprobe });
    }

    const entry = {
        mtime: stat.mtimeMs,
        mtimeDate: stat.mtime.toISOString().split('T')[0],
        size: stat.size,
        ffprobe
    };
    fileCache.set(safeId, entry);
    return entry;
}

// Synchronous version — returns from cache only, null if not cached
function getFileInfoCached(safeId) {
    return fileCache.get(safeId) || null;
}

// Get directory item counts (cached)
function getDirCounts(dirPath) {
    let dirMtime;
    try {
        dirMtime = fs.statSync(dirPath).mtimeMs;
    } catch {
        return { dirs: 0, files: 0 };
    }

    const cached = dirCountCache.get(dirPath);
    if (cached && cached.mtime === dirMtime) {
        return cached;
    }

    let dirs = 0, files = 0;
    try {
        const items = fs.readdirSync(dirPath, { withFileTypes: true });
        for (const item of items) {
            if (item.name.startsWith('.')) continue;
            if (item.isDirectory()) dirs++;
            else if (item.isFile() && SUPPORTED_EXT.includes(path.extname(item.name).toLowerCase())) files++;
        }
    } catch {}

    const result = { dirs, files, mtime: dirMtime };
    dirCountCache.set(dirPath, result);
    return result;
}

// Background scan: pre-warm cache for a directory
async function warmCache(targetDir, relDir) {
    try {
        const items = fs.readdirSync(targetDir, { withFileTypes: true });
        const videoFiles = items.filter(i => i.isFile() && SUPPORTED_EXT.includes(path.extname(i.name).toLowerCase()));

        for (const file of videoFiles) {
            const relPath = relDir ? `${relDir}/${file.name}` : file.name;
            const safeId = Buffer.from(relPath).toString('base64url');
            const filePath = path.join(targetDir, file.name);
            // Only warm if not already cached
            if (!fileCache.has(safeId)) {
                await getFileInfo(filePath, safeId);
            }
        }
    } catch {}
}

// Invalidate cache for a specific file
function invalidateFile(safeId) {
    fileCache.delete(safeId);
}

// Invalidate dir count cache for a path
function invalidateDirCount(dirPath) {
    dirCountCache.delete(dirPath);
}

module.exports = { getFileInfo, getFileInfoCached, getDirCounts, warmCache, invalidateFile, invalidateDirCount };
