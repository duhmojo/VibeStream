const fs = require('fs');
const path = require('path');
const { VIDEO_DIR, META_DIR, SUPPORTED_EXT } = require('./config');

const ISO639_MAP = {
    'eng': 'English', 'spa': 'Spanish', 'fre': 'French', 'fra': 'French',
    'deu': 'German', 'ger': 'German', 'jpn': 'Japanese', 'chi': 'Chinese', 'zho': 'Chinese',
    'rus': 'Russian', 'ita': 'Italian', 'por': 'Portuguese', 'kor': 'Korean', 'ara': 'Arabic'
};

function getLangLabel(code, title) {
    const lower = code?.toLowerCase();
    const lang = ISO639_MAP[lower] || (lower === 'und' || !code ? null : code);
    if (title && title.toLowerCase() !== 'subtitles') return lang ? `[${lang}] ${title}` : title;
    return lang || 'Unknown';
}

function formatBytes(bytes) {
    if (!+bytes) return '0 Bytes';
    const k = 1024, sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function formatDuration(seconds) {
    if (!seconds) return '00:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(seconds % 60).toString().padStart(2, '0');
    return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
}

function getImageOrientation(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const header = Buffer.alloc(2);
        fs.readSync(fd, header, 0, 2, 0);

        // PNG
        if (header[0] === 0x89 && header[1] === 0x50) {
            const ihdr = Buffer.alloc(8);
            fs.readSync(fd, ihdr, 0, 8, 16);
            fs.closeSync(fd);
            return ihdr.readUInt32BE(0) > ihdr.readUInt32BE(4) ? 'landscape' : 'portrait';
        }

        // JPEG - scan for SOF marker
        if (header[0] === 0xFF && header[1] === 0xD8) {
            const buf = Buffer.alloc(65536);
            const bytesRead = fs.readSync(fd, buf, 0, 65536, 0);
            fs.closeSync(fd);
            let i = 2;
            while (i < bytesRead - 9) {
                if (buf[i] !== 0xFF) { i++; continue; }
                const marker = buf[i + 1];
                if (marker === 0xC0 || marker === 0xC2) {
                    const h = buf.readUInt16BE(i + 5);
                    const w = buf.readUInt16BE(i + 7);
                    return w > h ? 'landscape' : 'portrait';
                }
                if (marker === 0xD9) break;
                if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) { i += 2; continue; }
                i += 2 + buf.readUInt16BE(i + 2);
            }
        }
        fs.closeSync(fd);
    } catch(e) {}
    return 'portrait';
}

function getDirectoryType(targetDir) {
    let current = targetDir;
    while (current.startsWith(VIDEO_DIR)) {
        const libPath = path.join(current, '.library');
        if (fs.existsSync(libPath)) {
            try {
                const data = JSON.parse(fs.readFileSync(libPath));
                if (data.type) return { type: data.type, inherited: current !== targetDir };
            } catch(e) {}
        }
        if (current === VIDEO_DIR) break;
        current = path.dirname(current);
    }
    return { type: 'files', inherited: targetDir !== VIDEO_DIR };
}

function getLatestFiles(count = 3) {
    const results = [];
    function walk(dir) {
        try {
            const items = fs.readdirSync(dir, { withFileTypes: true });
            for (const item of items) {
                if (['.metadata', '.appdata'].includes(item.name)) continue;
                const full = path.join(dir, item.name);
                if (item.isDirectory()) walk(full);
                else if (item.isFile() && SUPPORTED_EXT.includes(path.extname(item.name).toLowerCase())) {
                    const stat = fs.statSync(full);
                    const rel = path.relative(VIDEO_DIR, full).replace(/\\/g, '/');
                    const id = Buffer.from(rel).toString('base64url');
                    const metaPath = path.join(META_DIR, `${id}.meta`);
                    const imgPath = path.join(META_DIR, `${id}.png`);
                    let scraped = null;
                    try { if (fs.existsSync(metaPath)) scraped = JSON.parse(fs.readFileSync(metaPath)); } catch(e) {}
                    const hasImage = fs.existsSync(imgPath);
                    const orient = hasImage ? getImageOrientation(imgPath) : 'portrait';
                    const parsed = parseFilename(item.name);
                    let title = item.name;
                    if (scraped) title = scraped.title;
                    else if (parsed.season !== null) title = `${parsed.title} - S${String(parsed.season).padStart(2,'0')}E${String(parsed.episode).padStart(2,'0')}`;
                    results.push({ id, title, hasImage, orient, mtime: stat.mtimeMs });
                }
            }
        } catch(e) {}
    }
    walk(VIDEO_DIR);
    results.sort((a, b) => b.mtime - a.mtime);
    return results.slice(0, count);
}

function getShowStats(dirPath) {
    let seasons = new Set();
    let epCount = 0;
    try {
        function walk(current) {
            const items = fs.readdirSync(current, {withFileTypes: true});
            for (const item of items) {
                if (item.isDirectory() && !['.metadata', '.appdata'].includes(item.name)) walk(path.join(current, item.name));
                else if (item.isFile() && SUPPORTED_EXT.includes(path.extname(item.name).toLowerCase())) {
                    epCount++;
                    const p = parseFilename(item.name);
                    if (p.season !== null) seasons.add(p.season);
                }
            }
        }
        walk(dirPath);
    } catch(e){}
    return { seasons: seasons.size, episodes: epCount };
}

// --- Web Scraper Architecture ---
function parseFilename(filename) {
    let name = filename.replace(path.extname(filename), '');
    name = name.replace(/(1080p|720p|480p|2160p|4k|x264|x265|hevc|web-dl|webrip|bluray|brrip|hdtv)/ig, '');

    let season = null, episode = null;
    const seMatch = name.match(/[sS](\d{1,2})[eE](\d{1,3})/i) || name.match(/(\d{1,2})x(\d{1,3})/i);
    if (seMatch) {
        season = parseInt(seMatch[1], 10);
        episode = parseInt(seMatch[2], 10);
        name = name.substring(0, seMatch.index);
    } else {
        const epMatch = name.match(/[._\- ]ep(\d{1,3})\b/i);
        if (epMatch) {
            season = 1;
            episode = parseInt(epMatch[1], 10);
            name = name.substring(0, epMatch.index);
        } else {
            // XYY format: "Show Name - 312 - Episode Title" where 3=season, 12=episode
            const xyyMatch = name.match(/[._\- ]+(\d)(\d{2})[._\- ]+/);
            if (xyyMatch) {
                season = parseInt(xyyMatch[1], 10);
                episode = parseInt(xyyMatch[2], 10);
                name = name.substring(0, xyyMatch.index);
            }
        }
    }

    const yearMatch = name.match(/(19\d{2}|20\d{2})/);
    let year = null;
    if (yearMatch) {
        year = yearMatch[1];
        name = name.substring(0, yearMatch.index);
    }

    name = name.replace(/s\d{2}e\d{2}.*/i, '');
    name = name.replace(/[\[\](){}]/g, ' ').replace(/[._-]/g, ' ').replace(/\s+/g, ' ').trim();
    return { title: name, year, season, episode };
}

function cleanFilenameTitle(filename) {
    let name = filename.replace(path.extname(filename), '');
    // Strip resolution, encoding, source tags
    name = name.replace(/(1080p|720p|480p|240p|2160p|4k|x264|x265|h\.?264|h\.?265|hevc|avc|web-?dl|webrip|bluray|brrip|hdtv|dvdrip|aac|ac3|dts|mp3|flac|remux|proper|repack)\b/gi, '');
    // Strip bracketed/parenthesized tags like [XXX] or (XXX)
    name = name.replace(/[\[\(][^\]\)]*[\]\)]/g, '');
    // Preserve date-like patterns (DD.MM.YY, YY.MM.DD, etc.) by temporarily replacing them
    const datePlaceholders = [];
    name = name.replace(/\b(\d{1,4})[._-](\d{1,2})[._-](\d{1,4})\b/g, (match, a, b, c) => {
        const idx = datePlaceholders.length;
        datePlaceholders.push(`${a}.${b}.${c}`);
        return `\x00DATE${idx}\x00`;
    });
    // Replace delimiters with spaces
    name = name.replace(/[._-]/g, ' ');
    // Restore date placeholders
    name = name.replace(/\x00DATE(\d+)\x00/g, (_, idx) => datePlaceholders[parseInt(idx)]);
    // Clean up whitespace
    name = name.replace(/\s+/g, ' ').trim();
    // Title case: capitalize first letter of each word (only after space or start, not after apostrophes)
    name = name.replace(/(^|\s)([a-z])/g, (m, pre, ch) => pre + ch.toUpperCase());
    return name;
}

module.exports = { ISO639_MAP, getLangLabel, formatBytes, formatDuration, getImageOrientation, getDirectoryType, getLatestFiles, getShowStats, parseFilename, cleanFilenameTitle };
