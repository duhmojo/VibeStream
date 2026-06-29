const fs = require('fs');
const path = require('path');
const { VIDEO_DIR, META_DIR, SUPPORTED_EXT, resolveVideoPath } = require('../lib/config');
const { processFileMeta, processShowMeta } = require('../lib/scrapers');
const { getDirectoryType, parseFilename } = require('../lib/utils');
const { loadSettings, saveSettings } = require('../lib/settings');

// --- CRC32 for zip generation ---
const crc32Table = new Uint32Array(256);
for (let i = 0; i < 256; i++) { let c = i; for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); crc32Table[i] = c; }
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = crc32Table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

// --- Enhance/Upscale job tracker ---
const activeJobs = {}; // id -> { name, progress, status, detail, error, startTime, cancel }

// --- Actor registry helpers ---
const ACTORS_PATH = path.join(META_DIR, 'actors.json');

function loadActors() {
    try { return JSON.parse(fs.readFileSync(ACTORS_PATH, 'utf8')); } catch(e) { return { nextId: 1, actors: {} }; }
}

function saveActors(data) {
    fs.writeFileSync(ACTORS_PATH, JSON.stringify(data, null, 2));
}

function findOrCreateActor(name) {
    const data = loadActors();
    const trimmed = name.trim();
    const existing = Object.entries(data.actors).find(([, a]) => a.name.toLowerCase() === trimmed.toLowerCase());
    if (existing) return { data, id: existing[0] };
    const id = String(data.nextId++);
    data.actors[id] = { name: trimmed };
    saveActors(data);
    return { data, id };
}

// Resolve a relative dir path for write operations
function resolveWriteDir(relDir, deviceCode) {
    const resolved = path.resolve(VIDEO_DIR, relDir);
    if (!resolved.startsWith(VIDEO_DIR)) return null;
    return resolved;
}

// Rename a single video file/folder on disk and re-key its metadata sidecars.
// Returns { ok, newId } on success or { error, status } on failure.
function renameVideoEntry(id, newName) {
    if (!newName || !newName.trim()) return { error: 'New name is required', status: 400 };
    const sanitized = newName.trim().replace(/[<>:"|?*]/g, '_');
    if (!sanitized || sanitized === '.' || sanitized === '..') return { error: 'Invalid name', status: 400 };

    const relPath = Buffer.from(id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath || !fs.existsSync(filePath)) return { error: 'File not found', status: 404 };

    const dir = path.dirname(filePath);
    const newPath = path.join(dir, sanitized);
    if (newPath === filePath) return { ok: true, newId: id, unchanged: true }; // no change
    if (fs.existsSync(newPath)) return { error: 'A file with that name already exists', status: 409 };

    fs.renameSync(filePath, newPath);

    // Re-key metadata: compute new relPath and safeId
    const parentRel = path.dirname(relPath);
    const newRelPath = parentRel === '.' ? sanitized : parentRel + '/' + sanitized;
    const newId = Buffer.from(newRelPath).toString('base64url');

    // Move .meta file
    const oldMeta = path.join(META_DIR, `${id}.meta`);
    const newMeta = path.join(META_DIR, `${newId}.meta`);
    if (fs.existsSync(oldMeta)) fs.renameSync(oldMeta, newMeta);

    // Move .png poster
    const oldPng = path.join(META_DIR, `${id}.png`);
    const newPng = path.join(META_DIR, `${newId}.png`);
    if (fs.existsSync(oldPng)) fs.renameSync(oldPng, newPng);

    // Move thumbnail timestamps
    const oldThumbTimes = path.join(META_DIR, `${id}.thumbtimes`);
    const newThumbTimes = path.join(META_DIR, `${newId}.thumbtimes`);
    if (fs.existsSync(oldThumbTimes)) fs.renameSync(oldThumbTimes, newThumbTimes);

    // Move thumbnail files
    for (let ti = 1; ti <= 12; ti++) {
        const tnum = String(ti).padStart(2, '0');
        const oldThumb = path.join(META_DIR, `${id}.thumb_${tnum}.jpg`);
        const newThumb = path.join(META_DIR, `${newId}.thumb_${tnum}.jpg`);
        if (fs.existsSync(oldThumb)) fs.renameSync(oldThumb, newThumb);
    }

    return { ok: true, newId };
}

module.exports = function(app) {

app.post('/api/config/dir', (req, res) => {
    const relPath = req.query.dir || '';
    const newType = req.query.type;
    const targetDir = resolveWriteDir(relPath, req.deviceCode);
    if (!targetDir) return res.status(403).end();

    const libPath = path.join(targetDir, '.library');
    try {
        if (newType === 'inherit') {
            if (fs.existsSync(libPath)) fs.unlinkSync(libPath);
        } else {
            fs.writeFileSync(libPath, JSON.stringify({ type: newType }));
        }
        res.sendStatus(200);
    } catch(e) { res.status(500).send(e.message); }
});

app.post('/api/scan/library', async (req, res) => {
    res.sendStatus(202);
    const startTime = Date.now();
    const validIds = new Set();
    let totalFiles = 0, scraped = 0, skipped = 0, failed = 0;
    const delay = (ms) => new Promise(r => setTimeout(r, ms));

    console.log('[scan] Library scan started');

    async function walkAndScrape(dir) {
        const items = fs.readdirSync(dir, { withFileTypes: true });
        for (const item of items) {
            if (item.name === '.metadata' || item.name === '.library' || item.name === '.appdata') continue;
            const fullPath = path.join(dir, item.name);
            if (item.isDirectory()) {
                await walkAndScrape(fullPath);
            } else if (SUPPORTED_EXT.includes(path.extname(item.name).toLowerCase())) {
                totalFiles++;
                const relPath = path.relative(VIDEO_DIR, fullPath).replace(/\\/g, '/');
                const id = Buffer.from(relPath).toString('base64url');
                validIds.add(id);
                try {
                    const didScrape = await processFileMeta(id, relPath, -1);
                    if (didScrape) {
                        scraped++;
                        console.log(`[scan] Scraped: ${relPath}`);
                        await delay(500);
                    } else {
                        skipped++;
                    }
                } catch (e) {
                    failed++;
                    console.error(`[scan] Failed: ${relPath} — ${e.message}`);
                }
            }
        }
    }
    await walkAndScrape(VIDEO_DIR);

    // Scrape show-level metadata for show/anime directories
    try {
        function findShowDirs(dir) {
            const dirs = [];
            const items = fs.readdirSync(dir, { withFileTypes: true });
            for (const item of items) {
                if (!item.isDirectory() || ['.metadata', '.appdata'].includes(item.name)) continue;
                const fullPath = path.join(dir, item.name);
                const dirInfo = getDirectoryType(fullPath);
                if (dirInfo.type === 'shows' || dirInfo.type === 'anime') {
                    const relDir = path.relative(VIDEO_DIR, fullPath).replace(/\\/g, '/');
                    dirs.push({ fullPath, relDir, name: item.name, dirType: dirInfo.type });
                }
                dirs.push(...findShowDirs(fullPath));
            }
            return dirs;
        }
        const showDirs = findShowDirs(VIDEO_DIR);
        for (const sd of showDirs) {
            const dirId = Buffer.from(sd.relDir).toString('base64url');
            validIds.add(dirId);
            const parsed = parseFilename(sd.name + '.dummy');
            try {
                const didScrape = await processShowMeta(dirId, parsed.title || sd.name, parsed.year, sd.dirType);
                if (didScrape) {
                    console.log(`[scan] Show meta scraped: ${sd.relDir}`);
                    await delay(500);
                }
            } catch(e) {
                console.error(`[scan] Show meta failed: ${sd.relDir} — ${e.message}`);
            }
        }
    } catch(e) { console.error('[scan] Show meta scan error:', e.message); }

    // Clean orphaned metadata
    let orphaned = 0;
    try {
        const metaFiles = fs.readdirSync(META_DIR);
        for (const file of metaFiles) {
            const id = file.replace(/\.(meta|png)$/, '');
            if (!validIds.has(id)) {
                fs.unlinkSync(path.join(META_DIR, file));
                orphaned++;
            }
        }
    } catch (e) {}

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[scan] Library scan complete in ${elapsed}s — ${totalFiles} files found, ${scraped} scraped, ${skipped} already cached, ${failed} failed, ${orphaned} orphaned meta cleaned`);
});

app.post('/api/scan/folder', async (req, res) => {
    const relDir = req.body.dir || '';
    const targetDir = path.resolve(VIDEO_DIR, relDir);
    if (!targetDir.startsWith(VIDEO_DIR) || !fs.existsSync(targetDir)) {
        return res.status(403).json({ error: 'Invalid directory' });
    }
    res.sendStatus(202);
    const startTime = Date.now();
    let totalFiles = 0, scraped = 0, skipped = 0, failed = 0;
    const delay = (ms) => new Promise(r => setTimeout(r, ms));

    console.log(`[scan] Folder scan started: ${relDir || '/'}`);

    async function walkAndScrape(dir) {
        const items = fs.readdirSync(dir, { withFileTypes: true });
        for (const item of items) {
            if (['.metadata', '.library', '.appdata'].includes(item.name)) continue;
            const fullPath = path.join(dir, item.name);
            if (item.isDirectory()) {
                await walkAndScrape(fullPath);
            } else if (SUPPORTED_EXT.includes(path.extname(item.name).toLowerCase())) {
                totalFiles++;
                const relPath = path.relative(VIDEO_DIR, fullPath).replace(/\\/g, '/');
                const id = Buffer.from(relPath).toString('base64url');
                try {
                    const didScrape = await processFileMeta(id, relPath, -1);
                    if (didScrape) { scraped++; await delay(500); }
                    else skipped++;
                } catch (e) { failed++; }
            }
        }
    }
    await walkAndScrape(targetDir);

    // Scrape show-level metadata for this folder if it's a show/anime dir
    const dirInfo = getDirectoryType(targetDir);
    if ((dirInfo.type === 'shows' || dirInfo.type === 'anime') && relDir) {
        const dirId = Buffer.from(relDir).toString('base64url');
        const parsed = parseFilename(path.basename(targetDir) + '.dummy');
        try {
            const didScrape = await processShowMeta(dirId, parsed.title || path.basename(targetDir), parsed.year, dirInfo.type);
            if (didScrape) console.log(`[scan] Show meta scraped: ${relDir}`);
        } catch(e) {}
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[scan] Folder scan complete in ${elapsed}s — ${totalFiles} files, ${scraped} scraped, ${skipped} cached, ${failed} failed`);
});

app.post('/api/scan/file/:id', async (req, res) => {
    const relPath = Buffer.from(req.params.id, 'base64url').toString('utf-8');
    const forceIndex = req.query.scraper !== undefined ? parseInt(req.query.scraper) : -1;
    const updated = await processFileMeta(req.params.id, relPath, forceIndex);
    res.json({ success: updated });
});

app.post('/api/meta/clear', (req, res) => {
    try {
        if (fs.existsSync(META_DIR)) {
            const files = fs.readdirSync(META_DIR);
            for (const file of files) fs.unlinkSync(path.join(META_DIR, file));
        }
        res.sendStatus(200);
    } catch(e) { res.status(500).send(e.message); }
});

app.post('/api/meta/delete/:id', (req, res) => {
    const id = req.params.id;
    try {
        if (fs.existsSync(path.join(META_DIR, `${id}.meta`))) fs.unlinkSync(path.join(META_DIR, `${id}.meta`));
        if (fs.existsSync(path.join(META_DIR, `${id}.png`))) fs.unlinkSync(path.join(META_DIR, `${id}.png`));
        for (let ti = 1; ti <= 12; ti++) {
            const tp = path.join(META_DIR, `${id}.thumb_${String(ti).padStart(2, '0')}.jpg`);
            if (fs.existsSync(tp)) fs.unlinkSync(tp);
        }
        res.sendStatus(200);
    } catch(e) { res.status(500).send(e.message); }
});

app.post('/api/meta/clear-recursive/:id', (req, res) => {
    const id = req.params.id;
    const relPath = Buffer.from(id, 'base64url').toString('utf-8');
    const dirPath = resolveVideoPath(relPath);
    if (!dirPath) return res.status(403).json({ error: 'Forbidden' });

    let cleared = 0;
    try {
        // Clear meta for this directory itself
        if (fs.existsSync(path.join(META_DIR, `${id}.meta`))) { fs.unlinkSync(path.join(META_DIR, `${id}.meta`)); cleared++; }
        if (fs.existsSync(path.join(META_DIR, `${id}.png`))) { fs.unlinkSync(path.join(META_DIR, `${id}.png`)); cleared++; }

        // Walk directory recursively and clear meta for all files and subdirs
        function walkClear(dir) {
            const items = fs.readdirSync(dir, { withFileTypes: true });
            for (const item of items) {
                if (['.metadata', '.appdata'].includes(item.name)) continue;
                const fullPath = path.join(dir, item.name);
                const itemRel = path.relative(VIDEO_DIR, fullPath).replace(/\\/g, '/');
                const itemId = Buffer.from(itemRel).toString('base64url');
                // Clear .meta, .png, and thumbnails
                if (fs.existsSync(path.join(META_DIR, `${itemId}.meta`))) { fs.unlinkSync(path.join(META_DIR, `${itemId}.meta`)); cleared++; }
                if (fs.existsSync(path.join(META_DIR, `${itemId}.png`))) { fs.unlinkSync(path.join(META_DIR, `${itemId}.png`)); cleared++; }
                for (let ti = 1; ti <= 12; ti++) {
                    const tp = path.join(META_DIR, `${itemId}.thumb_${String(ti).padStart(2, '0')}.jpg`);
                    if (fs.existsSync(tp)) fs.unlinkSync(tp);
                }
                if (item.isDirectory()) walkClear(fullPath);
            }
        }
        if (fs.lstatSync(dirPath).isDirectory()) walkClear(dirPath);
        res.json({ cleared });
    } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/meta/title/:id', (req, res) => {
    const id = req.params.id;
    const { title } = req.body || {};
    if (!title || !title.trim()) return res.status(400).json({ error: 'Title is required' });
    try {
        const metaPath = path.join(META_DIR, `${id}.meta`);
        let meta = {};
        if (fs.existsSync(metaPath)) {
            try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) {}
        }
        meta.title = title.trim();
        fs.writeFileSync(metaPath, JSON.stringify(meta));
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Rename a file or folder on disk (and re-key metadata)
app.post('/api/rename/:id', (req, res) => {
    const { newName } = req.body || {};
    try {
        const result = renameVideoEntry(req.params.id, newName);
        if (result.error) return res.status(result.status || 500).json({ error: result.error });
        res.json({ ok: true, newId: result.newId });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Batch find/replace across the filenames of a set of files (e.g. a show season).
// Body: { ids: [safeId...], find: string, replace: string }. Literal (non-regex) replacement.
app.post('/api/batch-rename', (req, res) => {
    const { ids, find, replace } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'No files provided' });
    if (typeof find !== 'string' || find === '') return res.status(400).json({ error: 'Find text is required' });
    const replaceStr = typeof replace === 'string' ? replace : '';

    let renamed = 0, skipped = 0, failed = 0;
    const results = [];
    for (const id of ids) {
        let relPath;
        try { relPath = Buffer.from(id, 'base64url').toString('utf-8'); }
        catch (e) { failed++; results.push({ id, error: 'Invalid id' }); continue; }

        const oldName = path.basename(relPath);
        const newName = oldName.split(find).join(replaceStr);
        if (newName === oldName) { skipped++; results.push({ id, oldName, skipped: true }); continue; }

        try {
            const result = renameVideoEntry(id, newName);
            if (result.error) { failed++; results.push({ id, oldName, error: result.error }); }
            else { renamed++; results.push({ id, oldName, newName, newId: result.newId }); }
        } catch (e) { failed++; results.push({ id, oldName, error: e.message }); }
    }
    res.json({ ok: true, renamed, skipped, failed, results });
});

// --- Video Thumbnails (time series) ---
const THUMB_COUNT = 12;

app.get('/api/thumbnails/:id', (req, res) => {
    const id = req.params.id;
    const thumbs = [];
    for (let i = 1; i <= THUMB_COUNT; i++) {
        const num = String(i).padStart(2, '0');
        if (fs.existsSync(path.join(META_DIR, `${id}.thumb_${num}.jpg`))) {
            thumbs.push(`/meta/${id}.thumb_${num}.jpg`);
        }
    }
    // Load timestamps if available
    let times = null;
    const timesPath = path.join(META_DIR, `${id}.thumbtimes`);
    if (fs.existsSync(timesPath)) {
        try { times = JSON.parse(fs.readFileSync(timesPath, 'utf-8')); } catch {}
    }
    res.json({ thumbs, times });
});

app.post('/api/thumbnails/:id', async (req, res) => {
    const id = req.params.id;
    const relPath = Buffer.from(id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const { spawn } = require('child_process');

    try {
        // Get duration via ffprobe
        const duration = await new Promise((resolve, reject) => {
            const proc = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath]);
            let out = '';
            proc.stdout.on('data', d => out += d);
            proc.on('close', code => code === 0 ? resolve(parseFloat(out.trim()) || 0) : reject(new Error('ffprobe failed')));
            proc.on('error', reject);
        });

        if (duration < 10) return res.status(400).json({ error: 'Video too short for thumbnails' });

        // Generate thumbnails at evenly spaced intervals (skip first/last 2%)
        // Random offset (0-60s, capped to half the interval) so regenerating gives different frames
        const start = duration * 0.02;
        const end = duration * 0.98;
        const interval = (end - start) / (THUMB_COUNT - 1);
        const maxJitter = Math.min(60, interval * 0.5);
        const jitter = Math.random() * maxJitter;

        let completed = 0;
        const errors = [];
        const times = {};

        await Promise.all(Array.from({ length: THUMB_COUNT }, (_, i) => {
            const time = Math.min(start + (interval * i) + jitter, end);
            const num = String(i + 1).padStart(2, '0');
            const outPath = path.join(META_DIR, `${id}.thumb_${num}.jpg`);
            times[num] = Math.round(time);

            return new Promise((resolve) => {
                const proc = spawn('ffmpeg', [
                    '-v', 'error', '-ss', String(time), '-i', filePath,
                    '-vframes', '1', '-q:v', '4', '-vf', 'scale=320:-1',
                    '-y', outPath
                ]);
                proc.on('close', code => {
                    if (code === 0) completed++;
                    else errors.push(num);
                    resolve();
                });
                proc.on('error', () => { errors.push(num); resolve(); });
            });
        }));

        // Save timestamps
        const timesPath = path.join(META_DIR, `${id}.thumbtimes`);
        fs.writeFileSync(timesPath, JSON.stringify(times));

        res.json({ generated: completed, errors: errors.length, total: THUMB_COUNT, times });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/thumbnails/:id/set/:num', (req, res) => {
    const { id, num } = req.params;
    const thumbPath = path.join(META_DIR, `${id}.thumb_${num}.jpg`);
    const posterPath = path.join(META_DIR, `${id}.png`);
    if (!fs.existsSync(thumbPath)) return res.status(404).json({ error: 'Thumbnail not found' });
    try {
        // Remove existing poster first to avoid EPERM on some systems
        if (fs.existsSync(posterPath)) fs.unlinkSync(posterPath);
        const data = fs.readFileSync(thumbPath);
        fs.writeFileSync(posterPath, data);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/thumbnails/:id/capture', async (req, res) => {
    const id = req.params.id;
    const time = parseFloat(req.query.time);
    if (isNaN(time) || time < 0) return res.status(400).json({ error: 'Invalid time' });
    const relPath = Buffer.from(id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
    const posterPath = path.join(META_DIR, `${id}.png`);
    const { spawn } = require('child_process');
    try {
        await new Promise((resolve, reject) => {
            const proc = spawn('ffmpeg', ['-ss', String(time), '-i', filePath, '-vframes', '1', '-q:v', '2', '-y', posterPath]);
            proc.on('close', code => code === 0 ? resolve() : reject(new Error('ffmpeg failed')));
            proc.on('error', reject);
        });
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/delete/:id', (req, res) => {
    const relPath = Buffer.from(req.params.id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath) return res.status(403).send("Forbidden");
    try {
        if (fs.lstatSync(filePath).isDirectory()) fs.rmSync(filePath, { recursive: true, force: true });
        else fs.unlinkSync(filePath);
        if (fs.existsSync(path.join(META_DIR, `${req.params.id}.meta`))) fs.unlinkSync(path.join(META_DIR, `${req.params.id}.meta`));
        if (fs.existsSync(path.join(META_DIR, `${req.params.id}.png`))) fs.unlinkSync(path.join(META_DIR, `${req.params.id}.png`));
        // Clean up thumbnails
        for (let ti = 1; ti <= THUMB_COUNT; ti++) {
            const tp = path.join(META_DIR, `${req.params.id}.thumb_${String(ti).padStart(2, '0')}.jpg`);
            if (fs.existsSync(tp)) fs.unlinkSync(tp);
        }
        res.sendStatus(200);
    } catch (e) { res.status(500).send(e.message); }
});

// --- Directory Creation & File Upload ---
app.post('/api/mkdir', (req, res) => {
    const relDir = req.query.dir || '';
    const name = (req.body.name || '').trim();
    if (!name || /[\/\\]/.test(name) || name === '.' || name === '..' || name.includes('\0')) {
        return res.status(400).json({ error: 'Invalid folder name.' });
    }
    if (['.metadata', '.appdata'].includes(name)) {
        return res.status(400).json({ error: 'Reserved name.' });
    }
    const parentDir = resolveWriteDir(relDir, req.deviceCode);
    if (!parentDir) return res.status(403).json({ error: 'Forbidden.' });
    const targetDir = path.join(parentDir, name);
    if (fs.existsSync(targetDir)) return res.status(409).json({ error: 'Already exists.' });
    try {
        fs.mkdirSync(targetDir);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/upload', (req, res) => {
    const relDir = req.query.dir || '';
    const rawName = req.query.name;
    if (!rawName) return res.status(400).json({ error: 'Missing filename.' });

    const name = path.basename(rawName).replace(/[^\w\s.\-()[\]]/g, '_');
    const ext = path.extname(name).toLowerCase();
    if (!SUPPORTED_EXT.includes(ext)) return res.status(400).json({ error: 'Unsupported file type.' });

    const targetDir = resolveWriteDir(relDir, req.deviceCode);
    if (!targetDir || !fs.existsSync(targetDir)) {
        return res.status(403).json({ error: 'Invalid directory.' });
    }

    const filePath = path.join(targetDir, name);

    req.setTimeout(0);
    const writeStream = fs.createWriteStream(filePath);
    req.pipe(writeStream);
    writeStream.on('finish', () => res.json({ success: true, name: path.basename(filePath) }));
    writeStream.on('error', (e) => {
        try { fs.unlinkSync(filePath); } catch (_) {}
        res.status(500).json({ error: e.message });
    });
    req.on('error', () => {
        writeStream.destroy();
        try { fs.unlinkSync(filePath); } catch (_) {}
    });
});

// --- Folder listing for move browser ---
app.get('/api/folders', (req, res) => {
    const relDir = req.query.dir || '';
    const targetDir = resolveWriteDir(relDir, req.deviceCode);
    if (!targetDir || !fs.existsSync(targetDir)) {
        return res.status(403).json({ error: 'Invalid directory' });
    }
    try {
        const entries = fs.readdirSync(targetDir, { withFileTypes: true });
        let folders = entries
            .filter(e => e.isDirectory() && !['.metadata', '.appdata'].includes(e.name))
            .map(e => e.name)
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
        res.json({ folders, current: relDir });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// --- Move file/folder ---
app.post('/api/move', (req, res) => {
    const { id, destDir } = req.body;
    if (!id) return res.status(400).json({ error: 'Missing item id' });

    const relPath = Buffer.from(id, 'base64url').toString('utf-8');
    const srcPath = resolveVideoPath(relPath);
    if (!srcPath || !fs.existsSync(srcPath)) return res.status(404).json({ error: 'Source not found' });

    const targetParent = resolveWriteDir(destDir || '', req.deviceCode);
    if (!targetParent || !fs.existsSync(targetParent)) {
        return res.status(403).json({ error: 'Invalid destination' });
    }

    const itemName = path.basename(srcPath);
    const destPath = path.join(targetParent, itemName);

    if (destPath === srcPath) return res.status(400).json({ error: 'Source and destination are the same' });
    if (fs.existsSync(destPath)) return res.status(409).json({ error: 'An item with that name already exists in the destination' });

    // For directories, prevent moving into itself
    if (fs.lstatSync(srcPath).isDirectory() && destPath.startsWith(srcPath + path.sep)) {
        return res.status(400).json({ error: 'Cannot move a folder into itself' });
    }

    try {
        // Collect all files that need metadata re-keying before the move
        const metaExts = ['.meta', '.png', '.probe'];
        const filesToRekey = [];

        if (fs.lstatSync(srcPath).isDirectory()) {
            // Recursively find all files in the directory
            function walkDir(dir, relBase) {
                const entries = fs.readdirSync(dir, { withFileTypes: true });
                for (const entry of entries) {
                    if (['.metadata', '.appdata'].includes(entry.name)) continue;
                    const fullPath = path.join(dir, entry.name);
                    const rel = path.join(relBase, entry.name);
                    if (entry.isDirectory()) {
                        walkDir(fullPath, rel);
                    } else {
                        filesToRekey.push(rel);
                    }
                }
            }
            walkDir(srcPath, relPath);
        } else {
            filesToRekey.push(relPath);
        }

        // Move the file/folder — detect cross-device and copy+delete if needed
        const srcDev = fs.statSync(srcPath).dev;
        const destDev = fs.statSync(targetParent).dev;
        if (srcDev === destDev) {
            fs.renameSync(srcPath, destPath);
        } else {
            // Cross-device: recursive copy then delete
            fs.cpSync(srcPath, destPath, { recursive: true });
            fs.rmSync(srcPath, { recursive: true, force: true });
        }

        // Re-key metadata for all affected files
        const newRelBase = path.relative(VIDEO_DIR, destPath);
        for (const oldRel of filesToRekey) {
            const oldId = Buffer.from(oldRel).toString('base64url');
            // Compute new relative path
            const suffix = oldRel === relPath ? '' : oldRel.substring(relPath.length);
            const newRel = newRelBase + suffix;
            const newId = Buffer.from(newRel).toString('base64url');

            if (oldId === newId) continue;

            for (const ext of metaExts) {
                const oldMeta = path.join(META_DIR, `${oldId}${ext}`);
                const newMeta = path.join(META_DIR, `${newId}${ext}`);
                if (fs.existsSync(oldMeta)) {
                    fs.renameSync(oldMeta, newMeta);
                }
            }
            // Move thumbnail series
            for (let ti = 1; ti <= 12; ti++) {
                const tnum = String(ti).padStart(2, '0');
                const oldThumb = path.join(META_DIR, `${oldId}.thumb_${tnum}.jpg`);
                const newThumb = path.join(META_DIR, `${newId}.thumb_${tnum}.jpg`);
                if (fs.existsSync(oldThumb)) fs.renameSync(oldThumb, newThumb);
            }
        }

        res.json({ success: true, newPath: newRelBase });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/files/exists', (req, res) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids)) return res.json([]);
    const valid = ids.filter(id => {
        try {
            const rel = Buffer.from(id, 'base64url').toString('utf-8');
            const resolved = resolveVideoPath(rel);
            return resolved && fs.existsSync(resolved);
        } catch { return false; }
    });
    res.json(valid);
});

// --- Actor endpoints ---

// List all actors that appear in at least one meta file
app.get('/api/actors', (req, res) => {
    const data = loadActors();
    const visibleActorIds = new Set();
    try {
        const metaFiles = fs.readdirSync(META_DIR).filter(f => f.endsWith('.meta'));
        for (const f of metaFiles) {
            const fileId = f.replace('.meta', '');
            try {
                const meta = JSON.parse(fs.readFileSync(path.join(META_DIR, f), 'utf8'));
                if (meta.cast) meta.cast.forEach(id => visibleActorIds.add(id));
            } catch(e) {}
        }
    } catch(e) {}
    const filtered = {};
    for (const [id, actor] of Object.entries(data.actors)) {
        if (visibleActorIds.has(id)) filtered[id] = actor;
    }
    res.json(filtered);
});

// Create or find actor by name
app.post('/api/actors', (req, res) => {
    const { name } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'Name required' });
    const { id } = findOrCreateActor(name);
    const data = loadActors();
    res.json({ id, name: data.actors[id].name });
});

// Rename actor
app.put('/api/actors/:id', (req, res) => {
    const { name } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'Name required' });
    const data = loadActors();
    if (!data.actors[req.params.id]) return res.status(404).json({ error: 'Actor not found' });
    data.actors[req.params.id].name = name.trim();
    saveActors(data);
    res.json({ ok: true });
});

// Delete actor (remove from registry and all meta files)
app.delete('/api/actors/:id', (req, res) => {
    const data = loadActors();
    if (!data.actors[req.params.id]) return res.status(404).json({ error: 'Actor not found' });
    delete data.actors[req.params.id];
    saveActors(data);
    // Remove from all meta files
    try {
        const metaFiles = fs.readdirSync(META_DIR).filter(f => f.endsWith('.meta'));
        for (const f of metaFiles) {
            const mp = path.join(META_DIR, f);
            try {
                const meta = JSON.parse(fs.readFileSync(mp, 'utf8'));
                if (meta.cast && meta.cast.includes(req.params.id)) {
                    meta.cast = meta.cast.filter(c => c !== req.params.id);
                    fs.writeFileSync(mp, JSON.stringify(meta));
                }
            } catch(e) {}
        }
    } catch(e) {}
    res.json({ ok: true });
});

// Tag a video with an actor
app.post('/api/actors/tag/:fileId', (req, res) => {
    const { actorId, actorName } = req.body || {};
    let id = actorId;
    if (!id && actorName) {
        const result = findOrCreateActor(actorName);
        id = result.id;
    }
    if (!id) return res.status(400).json({ error: 'actorId or actorName required' });
    const metaPath = path.join(META_DIR, `${req.params.fileId}.meta`);
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch(e) {}
    if (!meta.cast) meta.cast = [];
    if (!meta.cast.includes(id)) {
        meta.cast.push(id);
        fs.writeFileSync(metaPath, JSON.stringify(meta));
    }
    const data = loadActors();
    res.json({ ok: true, actorId: id, actorName: data.actors[id]?.name || 'Unknown' });
});

// Untag an actor from a video
app.delete('/api/actors/tag/:fileId/:actorId', (req, res) => {
    const metaPath = path.join(META_DIR, `${req.params.fileId}.meta`);
    try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (meta.cast) {
            meta.cast = meta.cast.filter(c => c !== req.params.actorId);
            fs.writeFileSync(metaPath, JSON.stringify(meta));
        }
        res.json({ ok: true });
    } catch(e) { res.status(500).json({ error: e.message }); }
});

// Search videos by actor - returns matching file IDs
app.get('/api/actors/search/:actorId', (req, res) => {
    const scope = req.query.scope || 'global'; // global, folder, recursive
    const dir = req.query.dir || '';
    const actorId = req.params.actorId;
    const matches = [];
    try {
        const metaFiles = fs.readdirSync(META_DIR).filter(f => f.endsWith('.meta'));
        for (const f of metaFiles) {
            const mp = path.join(META_DIR, f);
            try {
                const meta = JSON.parse(fs.readFileSync(mp, 'utf8'));
                if (!meta.cast || !meta.cast.includes(actorId)) continue;
                const fileId = f.replace('.meta', '');
                const relPath = Buffer.from(fileId, 'base64url').toString('utf-8');
                if (scope === 'global') {
                    matches.push({ id: fileId, path: relPath, title: meta.title || path.basename(relPath) });
                } else if (scope === 'folder' && dir) {
                    if (path.dirname(relPath) === dir) {
                        matches.push({ id: fileId, path: relPath, title: meta.title || path.basename(relPath) });
                    }
                } else if (scope === 'recursive' && dir) {
                    if (relPath.startsWith(dir + '/') || path.dirname(relPath) === dir) {
                        matches.push({ id: fileId, path: relPath, title: meta.title || path.basename(relPath) });
                    }
                }
            } catch(e) {}
        }
    } catch(e) {}
    res.json(matches);
});

// --- Upscale / Enhance jobs ---

// Check if realesrgan-ncnn-vulkan is available
// Download remote upscaler bundle as zip
app.get('/api/enhance/remote-upscaler-download', (req, res) => {
    const zlib = require('zlib');
    const bundleDir = path.join(__dirname, '..', 'remote-upscaler');
    if (!fs.existsSync(bundleDir)) return res.status(404).send('Remote upscaler bundle not found');
    const files = ['upscale-server.js', 'upscale.py', 'config.json', 'setup.bat', 'start.bat'].filter(f => fs.existsSync(path.join(bundleDir, f)));
    if (files.length === 0) return res.status(404).send('No files to bundle');

    // Build zip in memory (pure Node, no external deps)
    const entries = [];
    for (const name of files) {
        const data = fs.readFileSync(path.join(bundleDir, name));
        const compressed = zlib.deflateRawSync(data);
        entries.push({ name, data, compressed });
    }
    const parts = [];
    let offset = 0;
    const centralDir = [];
    for (const e of entries) {
        const nameBuffer = Buffer.from(e.name, 'utf8');
        // Local file header
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); // signature
        local.writeUInt16LE(20, 4);          // version needed
        local.writeUInt16LE(0, 6);           // flags
        local.writeUInt16LE(8, 8);           // compression: deflate
        local.writeUInt16LE(0, 10);          // mod time
        local.writeUInt16LE(0, 12);          // mod date
        local.writeUInt32LE(crc32(e.data), 14);
        local.writeUInt32LE(e.compressed.length, 18);
        local.writeUInt32LE(e.data.length, 22);
        local.writeUInt16LE(nameBuffer.length, 26);
        local.writeUInt16LE(0, 28);          // extra field length
        parts.push(local, nameBuffer, e.compressed);
        // Central directory entry
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(8, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc32(e.data), 16);
        central.writeUInt32LE(e.compressed.length, 20);
        central.writeUInt32LE(e.data.length, 24);
        central.writeUInt16LE(nameBuffer.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        centralDir.push(central, nameBuffer);
        offset += 30 + nameBuffer.length + e.compressed.length;
    }
    const cdOffset = offset;
    let cdSize = 0;
    for (const b of centralDir) cdSize += b.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);
    const zipBuffer = Buffer.concat([...parts, ...centralDir, eocd]);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="vibestream-remote-upscaler.zip"');
    res.send(zipBuffer);
});

app.get('/api/enhance/capabilities', async (req, res) => {
    const { execSync } = require('child_process');
    const http = require('http');
    const caps = { ffmpeg: false, realesrgan: false, remoteModels: [] };
    try { execSync('ffmpeg -version', { stdio: 'ignore' }); caps.ffmpeg = true; } catch(e) {}

    // Query remote upscaler for available models
    const settings = loadSettings();
    const remoteHost = settings.remote_upscaler_host;
    const remoteToken = settings.remote_upscaler_token;
    if (remoteHost && remoteToken) {
        try {
            const statusUrl = new URL('/status', remoteHost);
            const remote = await new Promise((resolve, reject) => {
                const req = http.get({ hostname: statusUrl.hostname, port: statusUrl.port || 80, path: statusUrl.pathname, headers: { 'x-upscale-token': remoteToken }, timeout: 5000 }, resp => {
                    let body = '';
                    resp.on('data', d => body += d);
                    resp.on('end', () => { try { resolve(JSON.parse(body)); } catch(e) { reject(e); } });
                });
                req.on('error', reject);
                req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
            });
            caps.realesrgan = remote.realesrgan;
            caps.remoteModels = remote.models || [];
            caps.remoteConnected = true;
        } catch(e) {
            caps.remoteConnected = false;
        }
    }
    res.json(caps);
});

// Start an upscale job (Real-ESRGAN)
app.post('/api/enhance/upscale/:id', (req, res) => {
    const id = req.params.id;
    const relPath = Buffer.from(id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const scale = req.body?.scale || 2;
    const model = req.body?.model || 'realesrgan-x4plus';
    const keepSize = req.body?.keepSize !== false;
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const dir = path.dirname(filePath);
    const suffix = keepSize ? '_enhanced' : '_upscaled';
    const outName = `${base}${suffix}${ext}`;
    const outPath = path.join(dir, outName);
    if (fs.existsSync(outPath)) return res.status(409).json({ error: 'Output file already exists' });

    const jobId = 'upscale_' + Date.now();
    const { spawn } = require('child_process');

    // Step 1: Extract frames, Step 2: Upscale, Step 3: Re-encode
    // For efficiency, use ffmpeg to pipe frames through realesrgan
    // Simpler approach: extract to temp dir, upscale, re-encode
    const tmpDir = path.join(require('os').tmpdir(), 'vs-upscale-' + jobId);
    fs.mkdirSync(tmpDir, { recursive: true });
    const framesDir = path.join(tmpDir, 'frames');
    const upscaledDir = path.join(tmpDir, 'upscaled');
    fs.mkdirSync(framesDir);
    fs.mkdirSync(upscaledDir);

    activeJobs[jobId] = {
        name: path.basename(filePath),
        progress: 0,
        status: 'starting',
        detail: 'Extracting frames...',
        startTime: Date.now(),
        type: 'upscale'
    };
    res.json({ jobId });

    (async () => {
        try {
            // Get total frame count
            const totalFrames = await new Promise((resolve, reject) => {
                const proc = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', filePath]);
                let out = '';
                proc.stdout.on('data', d => out += d);
                proc.on('close', code => code === 0 ? resolve(parseInt(out.trim()) || 0) : reject(new Error('ffprobe failed')));
                proc.on('error', reject);
            });

            if (totalFrames < 1) throw new Error('Could not determine frame count');

            // Step 1: Extract frames as PNG
            activeJobs[jobId].status = 'extracting';
            activeJobs[jobId].detail = `Extracting ${totalFrames} frames...`;
            await new Promise((resolve, reject) => {
                const proc = spawn('ffmpeg', ['-i', filePath, '-qscale:v', '1', '-vsync', '0', path.join(framesDir, 'frame_%08d.png')]);
                let extracted = 0;
                proc.stderr.on('data', d => {
                    const m = d.toString().match(/frame=\s*(\d+)/);
                    if (m) {
                        extracted = parseInt(m[1]);
                        const pct = Math.round((extracted / totalFrames) * 25); // 0-25% for extraction
                        activeJobs[jobId].progress = pct;
                        activeJobs[jobId].detail = `Extracting frames: ${extracted}/${totalFrames}`;
                    }
                });
                proc.on('close', code => code === 0 ? resolve() : reject(new Error('Frame extraction failed')));
                proc.on('error', reject);
                activeJobs[jobId].cancel = () => { proc.kill('SIGKILL'); };
            });

            // Step 2: Upscale with Real-ESRGAN
            activeJobs[jobId].status = 'upscaling';
            activeJobs[jobId].detail = 'Upscaling with Real-ESRGAN...';
            await new Promise((resolve, reject) => {
                const proc = spawn('realesrgan-ncnn-vulkan', ['-i', framesDir, '-o', upscaledDir, '-n', model, '-s', String(scale), '-f', 'png']);
                proc.stderr.on('data', d => {
                    const msg = d.toString();
                    // realesrgan outputs progress like "12.34%"
                    const m = msg.match(/([\d.]+)%/);
                    if (m) {
                        const upscalePct = parseFloat(m[1]);
                        activeJobs[jobId].progress = 25 + Math.round(upscalePct * 0.5); // 25-75% for upscaling
                        activeJobs[jobId].detail = `Upscaling: ${m[1]}%`;
                    }
                });
                proc.on('close', code => code === 0 ? resolve() : reject(new Error('Real-ESRGAN upscale failed')));
                proc.on('error', reject);
                activeJobs[jobId].cancel = () => { proc.kill('SIGKILL'); };
            });

            // Step 3: Re-encode with ffmpeg (audio from original + upscaled frames)
            activeJobs[jobId].status = 'encoding';
            activeJobs[jobId].detail = 'Re-encoding video...';

            // Get framerate from original
            const fps = await new Promise((resolve, reject) => {
                const proc = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', filePath]);
                let out = '';
                proc.stdout.on('data', d => out += d);
                proc.on('close', code => {
                    if (code !== 0) return reject(new Error('ffprobe fps failed'));
                    const parts = out.trim().split('/');
                    resolve(parts.length === 2 ? (parseInt(parts[0]) / parseInt(parts[1])) : parseFloat(out.trim()) || 24);
                });
                proc.on('error', reject);
            });

            // Get original resolution for keepSize downscale
            let vfArgs = [];
            if (keepSize) {
                const origRes = await new Promise((resolve, reject) => {
                    const proc = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', filePath]);
                    let out = '';
                    proc.stdout.on('data', d => out += d);
                    proc.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error('ffprobe res failed')));
                    proc.on('error', reject);
                });
                const [w, h] = origRes.split(',').map(Number);
                if (w > 0 && h > 0) vfArgs = ['-vf', `scale=${w}:${h}:flags=lanczos`];
            }

            await new Promise((resolve, reject) => {
                const proc = spawn('ffmpeg', [
                    '-framerate', String(fps),
                    '-i', path.join(upscaledDir, 'frame_%08d.png'),
                    '-i', filePath,
                    '-map', '0:v:0', '-map', '1:a?', '-map', '1:s?',
                    ...vfArgs,
                    '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p',
                    '-c:a', 'copy', '-c:s', 'copy',
                    '-y', outPath
                ]);
                proc.stderr.on('data', d => {
                    const m = d.toString().match(/frame=\s*(\d+)/);
                    if (m) {
                        const encoded = parseInt(m[1]);
                        const pct = Math.round((encoded / totalFrames) * 25); // 75-100% for encoding
                        activeJobs[jobId].progress = 75 + pct;
                        activeJobs[jobId].detail = `Encoding: ${encoded}/${totalFrames} frames`;
                    }
                });
                proc.on('close', code => code === 0 ? resolve() : reject(new Error('Re-encoding failed')));
                proc.on('error', reject);
                activeJobs[jobId].cancel = () => { proc.kill('SIGKILL'); };
            });

            // Copy metadata to new file's ID
            try {
                const parentRel = path.dirname(relPath);
                const newRelPath = parentRel === '.' ? outName : parentRel + '/' + outName;
                const newId = Buffer.from(newRelPath).toString('base64url');
                if (newId !== id) {
                    const oldMetaPath = path.join(META_DIR, `${id}.meta`);
                    if (fs.existsSync(oldMetaPath)) fs.writeFileSync(path.join(META_DIR, `${newId}.meta`), fs.readFileSync(oldMetaPath));
                    const oldPng = path.join(META_DIR, `${id}.png`);
                    if (fs.existsSync(oldPng)) fs.writeFileSync(path.join(META_DIR, `${newId}.png`), fs.readFileSync(oldPng));
                }
            } catch(metaErr) { /* upscale succeeded, metadata copy is non-critical */ }

            activeJobs[jobId].progress = 100;
            activeJobs[jobId].status = 'complete';
            activeJobs[jobId].detail = `Upscaled to ${outName}`;
            delete activeJobs[jobId].cancel;
        } catch (e) {
            activeJobs[jobId].status = 'error';
            activeJobs[jobId].error = e.message;
            activeJobs[jobId].detail = 'Failed';
            delete activeJobs[jobId].cancel;
        } finally {
            // Cleanup temp dir
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(e) {}
            setTimeout(() => delete activeJobs[jobId], 120000);
        }
    })();
});

// FFmpeg enhance (re-encode with denoise + sharpen, saves permanently)
app.post('/api/enhance/ffmpeg/:id', (req, res) => {
    const id = req.params.id;
    const relPath = Buffer.from(id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const dir = path.dirname(filePath);
    const outName = `${base}_enhanced${ext}`;
    const outPath = path.join(dir, outName);
    if (fs.existsSync(outPath)) return res.status(409).json({ error: 'Enhanced file already exists' });

    const jobId = 'enhance_' + Date.now();
    const { spawn } = require('child_process');

    activeJobs[jobId] = {
        name: path.basename(filePath),
        progress: 0,
        status: 'starting',
        detail: 'Starting FFmpeg enhance...',
        startTime: Date.now(),
        type: 'enhance'
    };
    res.json({ jobId });

    (async () => {
        try {
            // Get duration for progress calculation
            const duration = await new Promise((resolve, reject) => {
                const proc = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath]);
                let out = '';
                proc.stdout.on('data', d => out += d);
                proc.on('close', code => code === 0 ? resolve(parseFloat(out.trim()) || 0) : reject(new Error('ffprobe failed')));
                proc.on('error', reject);
            });

            activeJobs[jobId].status = 'encoding';
            activeJobs[jobId].detail = 'Enhancing video...';

            await new Promise((resolve, reject) => {
                const proc = spawn('ffmpeg', [
                    '-i', filePath,
                    '-vf', 'hqdn3d=3:2:3:2,unsharp=5:5:0.8:3:3:0.4',
                    '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p',
                    '-c:a', 'copy', '-c:s', 'copy',
                    '-y', outPath
                ]);
                proc.stderr.on('data', d => {
                    const m = d.toString().match(/time=(\d+):(\d+):(\d+)/);
                    if (m && duration > 0) {
                        const secs = parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseInt(m[3]);
                        const pct = Math.min(99, Math.round((secs / duration) * 100));
                        activeJobs[jobId].progress = pct;
                        activeJobs[jobId].detail = `Enhancing: ${pct}%`;
                    }
                });
                proc.on('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg enhance failed')));
                proc.on('error', reject);
                activeJobs[jobId].cancel = () => { proc.kill('SIGKILL'); };
            });

            // Copy metadata to new file's ID
            try {
                const parentRel = path.dirname(relPath);
                const newRelPath = parentRel === '.' ? outName : parentRel + '/' + outName;
                const newId = Buffer.from(newRelPath).toString('base64url');
                if (newId !== id) {
                    const oldMetaPath = path.join(META_DIR, `${id}.meta`);
                    if (fs.existsSync(oldMetaPath)) fs.writeFileSync(path.join(META_DIR, `${newId}.meta`), fs.readFileSync(oldMetaPath));
                    const oldPng = path.join(META_DIR, `${id}.png`);
                    if (fs.existsSync(oldPng)) fs.writeFileSync(path.join(META_DIR, `${newId}.png`), fs.readFileSync(oldPng));
                }
            } catch(metaErr) { /* enhance succeeded, metadata copy is non-critical */ }

            activeJobs[jobId].progress = 100;
            activeJobs[jobId].status = 'complete';
            activeJobs[jobId].detail = `Enhanced to ${outName}`;
            delete activeJobs[jobId].cancel;
        } catch (e) {
            activeJobs[jobId].status = 'error';
            activeJobs[jobId].error = e.message;
            delete activeJobs[jobId].cancel;
            try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch(e) {}
        } finally {
            setTimeout(() => delete activeJobs[jobId], 120000);
        }
    })();
});

// Job status (polling endpoint)
app.get('/api/enhance/status', (req, res) => {
    const status = {};
    for (const [id, job] of Object.entries(activeJobs)) {
        const { cancel, ...rest } = job;
        status[id] = rest;
    }
    res.json(status);
});

// Cancel a job
app.post('/api/enhance/cancel/:jobId', (req, res) => {
    const job = activeJobs[req.params.jobId];
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.cancel) job.cancel();
    job.status = 'cancelled';
    job.detail = 'Cancelled by user';
    delete job.cancel;
    setTimeout(() => delete activeJobs[req.params.jobId], 30000);
    res.json({ ok: true });
});

// Remote upscale via network GPU machine
app.post('/api/enhance/remote/:id', async (req, res) => {
    const id = req.params.id;
    const relPath = Buffer.from(id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const settings = loadSettings();
    const remoteHost = settings.remote_upscaler_host;
    const remoteToken = settings.remote_upscaler_token;
    if (!remoteHost || !remoteToken) return res.status(400).json({ error: 'Remote upscaler not configured in settings' });

    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const dir = path.dirname(filePath);
    const keepSize = req.body?.keepSize !== false;
    const suffix = keepSize ? '_enhanced' : '_upscaled';
    const outName = `${base}${suffix}${ext}`;
    const outPath = path.join(dir, outName);
    if (fs.existsSync(outPath)) return res.status(409).json({ error: 'Output file already exists' });

    const scale = req.body?.scale || 2;
    const model = req.body?.model || 'RealESRGAN_x4plus';
    const jobId = 'remote_' + Date.now();
    const http = require('http');

    activeJobs[jobId] = { name: path.basename(filePath), progress: 0, status: 'uploading', detail: 'Uploading to remote...', startTime: Date.now(), type: 'remote-upscale' };
    res.json({ jobId });

    (async () => {
        try {
            const filename = path.basename(filePath);
            const stat = fs.statSync(filePath);
            const uploadUrl = new URL(`/upscale?scale=${scale}&model=${encodeURIComponent(model)}&filename=${encodeURIComponent(filename)}&keepSize=${keepSize}`, remoteHost);

            // Upload file
            const remoteJobId = await new Promise((resolve, reject) => {
                const opts = {
                    hostname: uploadUrl.hostname,
                    port: uploadUrl.port || 80,
                    path: uploadUrl.pathname + uploadUrl.search,
                    method: 'POST',
                    headers: { 'x-upscale-token': remoteToken, 'Content-Length': stat.size }
                };
                const req = http.request(opts, resp => {
                    let body = '';
                    resp.on('data', d => body += d);
                    resp.on('end', () => {
                        try {
                            const data = JSON.parse(body);
                            if (data.jobId) resolve(data.jobId);
                            else reject(new Error(data.error || 'No jobId'));
                        } catch(e) { reject(new Error('Bad response')); }
                    });
                });
                req.on('error', reject);
                const stream = fs.createReadStream(filePath);
                let sent = 0;
                stream.on('data', chunk => {
                    sent += chunk.length;
                    activeJobs[jobId].progress = Math.round((sent / stat.size) * 10);
                    activeJobs[jobId].detail = `Uploading: ${Math.round(sent / 1024 / 1024)}MB / ${Math.round(stat.size / 1024 / 1024)}MB`;
                });
                stream.pipe(req);
            });

            // Set up cancel to forward to remote
            activeJobs[jobId].cancel = () => {
                const cancelUrl = new URL(`/job/${remoteJobId}/cancel`, remoteHost);
                const cancelReq = http.request({ hostname: cancelUrl.hostname, port: cancelUrl.port || 80, path: cancelUrl.pathname, method: 'POST', headers: { 'x-upscale-token': remoteToken } });
                cancelReq.on('error', () => {});
                cancelReq.end();
            };

            // Poll remote job
            activeJobs[jobId].status = 'processing';
            activeJobs[jobId].detail = 'Processing on remote GPU...';
            const pollUrl = new URL(`/job/${remoteJobId}`, remoteHost);

            while (true) {
                await new Promise(r => setTimeout(r, 3000));
                const status = await new Promise((resolve, reject) => {
                    http.get({ hostname: pollUrl.hostname, port: pollUrl.port || 80, path: pollUrl.pathname, headers: { 'x-upscale-token': remoteToken } }, resp => {
                        let body = '';
                        resp.on('data', d => body += d);
                        resp.on('end', () => { try { resolve(JSON.parse(body)); } catch(e) { reject(e); } });
                    }).on('error', reject);
                });

                activeJobs[jobId].progress = status.progress;
                activeJobs[jobId].status = status.status;
                activeJobs[jobId].detail = status.detail || status.status;

                if (status.status === 'complete') break;
                if (status.status === 'error') throw new Error(status.error || 'Remote processing failed');
                if (status.status === 'cancelled') throw new Error('Cancelled on remote');
            }

            // Download result
            activeJobs[jobId].status = 'downloading';
            activeJobs[jobId].detail = 'Downloading result...';
            const dlUrl = new URL(`/job/${remoteJobId}/download`, remoteHost);

            await new Promise((resolve, reject) => {
                http.get({ hostname: dlUrl.hostname, port: dlUrl.port || 80, path: dlUrl.pathname + `?token=${remoteToken}`, headers: { 'x-upscale-token': remoteToken } }, resp => {
                    if (resp.statusCode !== 200) return reject(new Error('Download failed: ' + resp.statusCode));
                    const total = parseInt(resp.headers['content-length'] || '0');
                    const writer = fs.createWriteStream(outPath);
                    let received = 0;
                    resp.on('data', chunk => {
                        received += chunk.length;
                        writer.write(chunk);
                        if (total > 0) {
                            activeJobs[jobId].progress = 90 + Math.round((received / total) * 10);
                            activeJobs[jobId].detail = `Downloading: ${Math.round(received / 1024 / 1024)}MB / ${Math.round(total / 1024 / 1024)}MB`;
                        }
                    });
                    resp.on('end', () => { writer.end(); resolve(); });
                    resp.on('error', reject);
                }).on('error', reject);
            });

            // Copy metadata to new file's ID
            try {
                const parentRel = path.dirname(relPath);
                const newRelPath = parentRel === '.' ? outName : parentRel + '/' + outName;
                const newId = Buffer.from(newRelPath).toString('base64url');
                if (newId !== id) {
                    const oldMetaPath = path.join(META_DIR, `${id}.meta`);
                    if (fs.existsSync(oldMetaPath)) fs.writeFileSync(path.join(META_DIR, `${newId}.meta`), fs.readFileSync(oldMetaPath));
                    const oldPng = path.join(META_DIR, `${id}.png`);
                    if (fs.existsSync(oldPng)) fs.writeFileSync(path.join(META_DIR, `${newId}.png`), fs.readFileSync(oldPng));
                }
            } catch(metaErr) { /* upscale succeeded, metadata copy is non-critical */ }

            activeJobs[jobId].progress = 100;
            activeJobs[jobId].status = 'complete';
            activeJobs[jobId].detail = `Upscaled to ${outName}`;
        } catch(e) {
            activeJobs[jobId].status = 'error';
            activeJobs[jobId].error = e.message;
            activeJobs[jobId].detail = 'Failed';
            try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch(e) {}
        } finally {
            delete activeJobs[jobId].cancel;
            setTimeout(() => delete activeJobs[jobId], 120000);
        }
    })();
});

};
