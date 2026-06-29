const fs = require('fs');
const https = require('https');
const { loadSettings } = require('./settings');
const { formatBytes } = require('./utils');

const activeDownloads = {}; // id -> { name, progress, status, error, source, startTime }

// --- Download Sources Architecture ---
const downloadSources = [
    {
        name: 'TMDB Trailers',
        disabled: () => !loadSettings().TMDB_API_KEY,
        searchableFields: [
            { name: 'q', label: 'Search Title (Movie or Show)', type: 'text' },
            { name: 'type', label: 'Media Type', type: 'list', options: 'movie,tv' }
        ],
        query: async (params) => {
            const key = loadSettings().TMDB_API_KEY;
            if (!params.q) return [];
            const type = params.type || 'movie';

            try {
                const searchRes = await fetch(`https://api.themoviedb.org/3/search/${type}?api_key=${key}&query=${encodeURIComponent(params.q)}`);
                const searchData = await searchRes.json();

                if (!searchData.results) return [];

                const results = [];
                for (const item of searchData.results.slice(0, 10)) {
                    if (results.length >= 10) break;

                    const detailRes = await fetch(`https://api.themoviedb.org/3/${type}/${item.id}?api_key=${key}`);
                    const detail = await detailRes.json();

                    const videoRes = await fetch(`https://api.themoviedb.org/3/${type}/${item.id}/videos?api_key=${key}`);
                    const videoData = await videoRes.json();

                    if (videoData.results) {
                        videoData.results.filter(v => v.site === 'YouTube').forEach(v => {
                            if (results.length < 10) {
                                results.push({
                                    id: `tmdb-${v.id}`,
                                    name: `[${v.type}] ${item.title || item.name} - ${v.name}.mp4`,
                                    url: `https://www.youtube.com/watch?v=${v.key}`,
                                    size: 'YouTube',
                                    meta: {
                                        title: `${item.title || item.name} - ${v.name}`,
                                        year: (item.release_date || item.first_air_date || '').slice(0, 4) || null,
                                        releaseDate: item.release_date || item.first_air_date || null,
                                        rating: detail.vote_average ? `${detail.vote_average.toFixed(1)}/10` : 'NR',
                                        genres: (detail.genres || []).map(g => g.name).join(', '),
                                        plot: item.overview || '',
                                        posterUrl: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
                                        source: 'TMDB'
                                    }
                                });
                            }
                        });
                    }
                }
                return results;
            } catch (e) {
                return [];
            }
        },
        download: async (item, targetPath, onProgress, onComplete, onError) => {
            return downloadYouTubeItem(item, targetPath, onProgress, onComplete, onError);
        }
    },
    {
        name: 'YouTube Channels',
        disabled: () => false,
        searchableFields: async () => {
            const settings = loadSettings();
            const channels = settings.youtube_channels || [];
            const channelOptions = channels.map(c => c.name);
            return [
                ...(channelOptions.length > 0 ? [{
                    name: 'channel',
                    label: 'Channel',
                    type: 'list',
                    options: channelOptions.join(',')
                }] : []),
                { name: 'q', label: 'Filter by Title (Optional)', type: 'text' }
            ];
        },
        query: async (params) => {
            const settings = loadSettings();
            const channels = settings.youtube_channels || [];
            if (channels.length === 0) return [];

            const selected = channels.find(c => c.name === params.channel);
            if (!selected) return [];

            try {
                const fetchLimit = params.q ? '50' : '10';

                function ytdlpList(tabUrl) {
                    return new Promise((resolve) => {
                        const proc = require('child_process').spawn('yt-dlp', [
                            '--flat-playlist', '--no-download',
                            '--print', '%(id)s\t%(title)s\t%(duration)s\t%(upload_date)s',
                            '--playlist-end', fetchLimit,
                            '--no-warnings',
                            tabUrl
                        ]);
                        let stdout = '', stderr = '';
                        proc.stdout.on('data', d => stdout += d);
                        proc.stderr.on('data', d => stderr += d);
                        proc.on('close', () => resolve(stdout.trim()));
                        proc.on('error', () => resolve(''));
                    });
                }

                const result = await ytdlpList(selected.url);

                const allLines = result ? result.split('\n').filter(Boolean) : [];

                if (allLines.length === 0) return [];

                const seen = new Set();
                let entries = allLines.map(line => {
                    const [id, title, duration, date] = line.split('\t');
                    if (!id || seen.has(id)) return null;
                    seen.add(id);
                    return { id, title: title || id, duration: parseInt(duration) || 0, date: date || '' };
                }).filter(Boolean);

                entries.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

                if (params.q) {
                    const q = params.q.toLowerCase();
                    entries = entries.filter(e => e.title.toLowerCase().includes(q));
                }

                const channelLabel = selected.name.replace(/ - (Videos|Live)$/, '');
                return entries.slice(0, 10).map(e => {
                    const durStr = e.duration ? `${Math.floor(e.duration / 60)}:${(e.duration % 60).toString().padStart(2, '0')}` : '';
                    const dateStr = e.date && e.date !== 'NA' ? `${e.date.slice(0,4)}-${e.date.slice(4,6)}-${e.date.slice(6,8)}` : '';
                    const displayMeta = [durStr, dateStr].filter(Boolean).join(' | ');
                    return {
                        id: `ytc-${e.id}`,
                        name: `${e.title}.mp4`,
                        url: `https://www.youtube.com/watch?v=${e.id}`,
                        size: displayMeta || 'YouTube',
                        thumbnail: `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
                        meta: {
                            title: e.title,
                            releaseDate: dateStr || null,
                            year: e.date && e.date !== 'NA' ? e.date.slice(0, 4) : null,
                            plot: '',
                            genres: '',
                            rating: 'NR',
                            posterUrl: `https://i.ytimg.com/vi/${e.id}/maxresdefault.jpg`,
                            source: 'YouTube',
                            channel: channelLabel
                        }
                    };
                });
            } catch (e) {
                return [];
            }
        },
        download: async (item, targetPath, onProgress, onComplete, onError) => {
            return downloadYouTubeItem(item, targetPath, onProgress, onComplete, onError);
        }
    },
];

// --- Archive.org Download Source ---
const archiveOrgSource = {
    name: 'Archive.org',
    disabled: () => false,
    searchableFields: [
        { name: 'url', label: 'Archive.org URL (e.g. https://archive.org/details/...)', type: 'text' },
        { name: 'ext', label: 'File Type', type: 'list', options: 'All Media,Video Only,Audio Only,mp4,mkv,avi,mov,webm,ogv,mp3,flac,ogg,wav,m4a,aac', default: 'All Media' }
    ],
    query: async (params) => {
        if (!params.url) return [];
        // Extract identifier from URL
        const urlMatch = params.url.match(/archive\.org\/details\/([^\/\?#]+)/);
        if (!urlMatch) return [];
        const identifier = urlMatch[1];

        try {
            const metaRes = await fetch(`https://archive.org/metadata/${identifier}`);
            if (!metaRes.ok) throw new Error(`HTTP ${metaRes.status}`);
            const meta = await metaRes.json();

            const title = meta.metadata?.title || identifier;
            const videoExts = ['mp4','mkv','avi','wmv','mov','flv','mpg','mpeg','ts','m4v','webm','ogv'];
            const audioExts = ['mp3','flac','ogg','wav','m4a','aac','wma','opus'];
            const allExts = [...videoExts, ...audioExts];

            const extFilter = (params.ext || 'All Media').trim();
            let allowedExts;
            if (extFilter === 'All Media') allowedExts = allExts;
            else if (extFilter === 'Video Only') allowedExts = videoExts;
            else if (extFilter === 'Audio Only') allowedExts = audioExts;
            else allowedExts = [extFilter.toLowerCase()];

            const files = (meta.files || []).filter(f => {
                const ext = (f.name || '').split('.').pop().toLowerCase();
                return allowedExts.includes(ext);
            });

            return files.map(f => {
                const sizeBytes = parseInt(f.size) || 0;
                const sizeStr = formatBytes(sizeBytes);
                const ext = (f.name || '').split('.').pop().toLowerCase();
                const isAudio = ['mp3','flac','ogg','wav','m4a','aac','wma','opus'].includes(ext);

                return {
                    id: `archive-${Buffer.from(f.name).toString('base64url').substring(0, 20)}`,
                    name: f.name,
                    url: `https://archive.org/download/${identifier}/${encodeURIComponent(f.name)}`,
                    size: sizeStr + (f.format ? ` | ${f.format}` : ''),
                    sizeBytes,
                    date: f.mtime ? new Date(parseInt(f.mtime) * 1000).toISOString().slice(0, 10) : '',
                    archiveTitle: title,
                    archiveIdentifier: identifier,
                    isAudio,
                    meta: {
                        title: f.name.replace(/\.[^.]+$/, ''),
                        source: 'Archive.org'
                    }
                };
            });
        } catch (e) {
            throw new Error('Archive.org lookup failed: ' + e.message);
        }
    },
    download: async (item, targetPath, onProgress, onComplete, onError) => {
        let isCancelled = false;
        let request = null;

        (async () => {
            try {
                function makeRequest(targetUrl) {
                    request = https.get(targetUrl, (res) => {
                        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                            res.resume();
                            makeRequest(new URL(res.headers.location, targetUrl).toString());
                            return;
                        }
                        startDownload(res);
                    }).on('error', (e) => {
                        if (!isCancelled) onError(e);
                    });
                }

                makeRequest(item.url);

                function startDownload(res) {
                    if (res.statusCode !== 200) {
                        onError(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
                        return;
                    }

                    const total = parseInt(res.headers['content-length'], 10);
                    let loaded = 0;
                    const writer = fs.createWriteStream(targetPath);

                    res.on('data', (chunk) => {
                        if (isCancelled) { res.destroy(); writer.destroy(); return; }
                        loaded += chunk.length;
                        writer.write(chunk);
                        if (total) {
                            const pct = Math.round((loaded / total) * 100);
                            onProgress(pct, `${formatBytes(loaded)} / ${formatBytes(total)}`);
                        } else {
                            onProgress(0, `${formatBytes(loaded)} downloaded`);
                        }
                    });

                    res.on('end', () => {
                        if (!isCancelled) { writer.end(); onComplete(); }
                    });

                    res.on('error', (e) => {
                        writer.destroy();
                        if (fs.existsSync(targetPath)) try { fs.unlinkSync(targetPath); } catch (_) {}
                        onError(e);
                    });
                }

            } catch (e) {
                if (fs.existsSync(targetPath)) try { fs.unlinkSync(targetPath); } catch (_) {}
                onError(e);
            }
        })();

        return () => {
            isCancelled = true;
            if (request) request.destroy();
            if (fs.existsSync(targetPath)) try { fs.unlinkSync(targetPath); } catch (_) {}
        };
    }
};

downloadSources.push(archiveOrgSource);

async function downloadYouTubeItem(item, targetPath, onProgress, onComplete, onError) {
    let proc = null;

    (async () => {
        try {
            onProgress(0, 'Downloading via yt-dlp...');

            const args = [
                '-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
                '--merge-output-format', 'mp4',
                '--newline',
                '--progress',
            ];
            if (item.referer) args.push('--referer', item.referer);
            args.push('-o', targetPath, item.url);

            proc = require('child_process').spawn('yt-dlp', args);

            let lastError = '';

            proc.stdout.on('data', (data) => {
                const line = data.toString();
                const pctMatch = line.match(/(\d+\.?\d*)%/);
                if (pctMatch) {
                    const pct = Math.round(parseFloat(pctMatch[1]));
                    const sizeMatch = line.match(/of\s+~?\s*([\d.]+\w+)/);
                    const speedMatch = line.match(/at\s+([\d.]+\w+\/s)/);
                    let detail = `${pct}%`;
                    if (sizeMatch) detail += ` of ${sizeMatch[1]}`;
                    if (speedMatch) detail += ` at ${speedMatch[1]}`;
                    onProgress(pct, detail);
                }
            });

            proc.stderr.on('data', (data) => {
                lastError += data.toString();
            });

            proc.on('close', (code) => {
                proc = null;
                if (code === 0) {
                    onComplete();
                } else {
                    if (fs.existsSync(targetPath)) try { fs.unlinkSync(targetPath); } catch (_) { }
                    onError(new Error(lastError.trim() || `yt-dlp exited with code ${code}`));
                }
            });

            proc.on('error', (e) => {
                proc = null;
                if (e.code === 'ENOENT') {
                    onError(new Error('yt-dlp is not installed. Install it with: brew install yt-dlp'));
                } else {
                    onError(e);
                }
            });

        } catch (e) {
            if (fs.existsSync(targetPath)) try { fs.unlinkSync(targetPath); } catch (_) { }
            onError(e);
        }
    })();

    return () => {
        if (proc) { proc.kill('SIGTERM'); proc = null; }
        if (fs.existsSync(targetPath)) try { fs.unlinkSync(targetPath); } catch (_) { }
    };
}

module.exports = { downloadSources, downloadYouTubeItem, activeDownloads };
