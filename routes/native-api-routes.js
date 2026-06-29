const fs = require('fs');
const path = require('path');
const { VIDEO_DIR, META_DIR, SUPPORTED_EXT, resolveVideoPath } = require('../lib/config');
const { parseFilename, formatDuration, getLangLabel, getDirectoryType, getShowStats, getImageOrientation } = require('../lib/utils');
const { getMetadata } = require('../lib/ffmpeg');

module.exports = function(app) {

// Enriched library listing for native apps
app.get('/api/library', (req, res) => {
    let requestedDir = req.query.dir || '';
    if (requestedDir === '.') requestedDir = '';

    const targetDir = resolveVideoPath(requestedDir);
    if (!targetDir) return res.status(403).json({ error: 'Access denied' });
    const cleanDir = requestedDir || '';

    const dirInfo = getDirectoryType(targetDir);

    try {
        const items = fs.readdirSync(targetDir, { withFileTypes: true });
        const result = [];

        // Directories
        for (const item of items) {
            if (!item.isDirectory() || ['.metadata', '.appdata'].includes(item.name)) continue;
            const dirPath = path.join(targetDir, item.name);
            const relPath = path.relative(VIDEO_DIR, dirPath).replace(/\\/g, '/');
            const dirId = Buffer.from(relPath).toString('base64url');

            // Check for folder poster
            const imgPath = path.join(META_DIR, `${dirId}.png`);
            const hasImage = fs.existsSync(imgPath);

            // Check for folder metadata
            const metaPath = path.join(META_DIR, `${dirId}.meta`);
            let scraped = null;
            try { if (fs.existsSync(metaPath)) scraped = JSON.parse(fs.readFileSync(metaPath)); } catch(e) {}

            const childDirInfo = getDirectoryType(dirPath);
            const entry = {
                type: 'directory',
                name: item.name,
                path: relPath,
                dirType: childDirInfo.type,
                hasImage,
                title: scraped?.title || item.name,
                plot: scraped?.plot || null
            };

            if (childDirInfo.type === 'show') {
                const stats = getShowStats(dirPath);
                entry.seasons = stats.seasons;
                entry.episodes = stats.episodes;
            }

            result.push(entry);
        }

        // Files
        for (const item of items) {
            if (!item.isFile() || !SUPPORTED_EXT.includes(path.extname(item.name).toLowerCase())) continue;
            const relPath = path.relative(VIDEO_DIR, path.join(targetDir, item.name)).replace(/\\/g, '/');
            const id = Buffer.from(relPath).toString('base64url');

            const metaPath = path.join(META_DIR, `${id}.meta`);
            const imgPath = path.join(META_DIR, `${id}.png`);
            let scraped = null;
            try { if (fs.existsSync(metaPath)) scraped = JSON.parse(fs.readFileSync(metaPath)); } catch(e) {}
            const hasImage = fs.existsSync(imgPath);
            const orient = hasImage ? getImageOrientation(imgPath) : 'portrait';

            const parsed = parseFilename(item.name);
            let title = item.name;
            if (scraped?.title) title = scraped.title;
            else if (parsed.season !== null) title = `${parsed.title} - S${String(parsed.season).padStart(2,'0')}E${String(parsed.episode).padStart(2,'0')}`;

            const stat = fs.statSync(path.join(targetDir, item.name));

            result.push({
                type: 'file',
                id,
                name: item.name,
                title,
                hasImage,
                imageOrientation: orient,
                size: stat.size,
                plot: scraped?.plot || null,
                rating: scraped?.rating || null,
                genres: scraped?.genres || null,
                releaseDate: scraped?.releaseDate || null,
                source: scraped?.source || null,
                season: scraped?.season ?? parsed.season,
                episode: scraped?.episode ?? parsed.episode
            });
        }

        res.json({ dir: cleanDir, dirType: dirInfo.type, items: result });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Recently added files across all directories
app.get('/api/recent', (req, res) => {
    const limit = parseInt(req.query.limit) || 20;
    const allFiles = [];

    function scanDir(dir) {
        try {
            const items = fs.readdirSync(dir, { withFileTypes: true });
            for (const item of items) {
                if (item.isDirectory() && !['.metadata', '.appdata'].includes(item.name)) {
                    scanDir(path.join(dir, item.name));
                } else if (item.isFile() && SUPPORTED_EXT.includes(path.extname(item.name).toLowerCase())) {
                    const fullPath = path.join(dir, item.name);
                    const stat = fs.statSync(fullPath);
                    const relPath = path.relative(VIDEO_DIR, fullPath).replace(/\\/g, '/');
                    const id = Buffer.from(relPath).toString('base64url');
                    allFiles.push({ id, name: item.name, relPath, mtime: stat.mtimeMs, size: stat.size });
                }
            }
        } catch(e) {}
    }
    scanDir(VIDEO_DIR);

    const recent = allFiles.sort((a, b) => b.mtime - a.mtime).slice(0, limit);

    const result = recent.map(f => {
        const metaPath = path.join(META_DIR, `${f.id}.meta`);
        const imgPath = path.join(META_DIR, `${f.id}.png`);
        let scraped = null;
        try { if (fs.existsSync(metaPath)) scraped = JSON.parse(fs.readFileSync(metaPath)); } catch(e) {}
        const hasImage = fs.existsSync(imgPath);

        const parsed = parseFilename(f.name);
        let title = f.name;
        if (scraped?.title) title = scraped.title;
        else if (parsed.season !== null) title = `${parsed.title} - S${String(parsed.season).padStart(2,'0')}E${String(parsed.episode).padStart(2,'0')}`;

        return {
            type: 'file',
            id: f.id,
            name: f.name,
            title,
            hasImage,
            size: f.size,
            plot: scraped?.plot || null,
            rating: scraped?.rating || null,
            genres: scraped?.genres || null,
            releaseDate: scraped?.releaseDate || null,
            source: scraped?.source || null,
            season: scraped?.season ?? parsed.season,
            episode: scraped?.episode ?? parsed.episode
        };
    });

    res.json({ items: result });
});

// File detail with ffprobe metadata for player
app.get('/api/file/:id', async (req, res) => {
    const fileId = req.params.id;
    const relPath = Buffer.from(fileId, 'base64url').toString('utf-8');

    const filePath = resolveVideoPath(relPath);
    if (!filePath || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found' });
    }

    try {
        const ffprobe = await getMetadata(filePath);
        const metaPath = path.join(META_DIR, `${fileId}.meta`);
        const imgPath = path.join(META_DIR, `${fileId}.png`);
        let scraped = null;
        try { if (fs.existsSync(metaPath)) scraped = JSON.parse(fs.readFileSync(metaPath)); } catch(e) {}
        const hasImage = fs.existsSync(imgPath);

        const parsed = parseFilename(path.basename(relPath));
        let title = path.basename(filePath);
        if (scraped?.title) title = scraped.title;

        res.json({
            id: fileId,
            title,
            filename: path.basename(relPath),
            duration: ffprobe.duration,
            resolution: ffprobe.resolution,
            bitRate: ffprobe.bit_rate,
            hasImage,
            plot: scraped?.plot || null,
            rating: scraped?.rating || null,
            genres: scraped?.genres || null,
            releaseDate: scraped?.releaseDate || null,
            source: scraped?.source || null,
            season: scraped?.season ?? parsed.season,
            episode: scraped?.episode ?? parsed.episode,
            audioTracks: ffprobe.audioTracks.map(t => ({
                index: t.index,
                language: t.tags?.language || null,
                title: t.tags?.title || null,
                label: getLangLabel(t.tags?.language, t.tags?.title),
                codec: t.codec_name,
                channels: t.channels
            })),
            subtitleTracks: ffprobe.subTracks.map(t => ({
                index: t.index,
                language: t.tags?.language || null,
                title: t.tags?.title || null,
                label: getLangLabel(t.tags?.language, t.tags?.title),
                codec: t.codec_name
            })),
            error: ffprobe.error || false
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

};
