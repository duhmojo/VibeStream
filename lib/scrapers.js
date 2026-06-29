const fs = require('fs');
const path = require('path');
const { loadSettings } = require('./settings');
const { VIDEO_DIR, META_DIR } = require('./config');
const { parseFilename, getDirectoryType, cleanFilenameTitle } = require('./utils');

const ACTORS_PATH = path.join(META_DIR, 'actors.json');

function loadActors() {
    try { return JSON.parse(fs.readFileSync(ACTORS_PATH, 'utf8')); } catch(e) { return { nextId: 1, actors: {} }; }
}

function saveActors(data) {
    fs.writeFileSync(ACTORS_PATH, JSON.stringify(data, null, 2));
}

function registerActors(names) {
    if (!names || names.length === 0) return [];
    const data = loadActors();
    const ids = [];
    for (const name of names) {
        const trimmed = name.trim();
        if (!trimmed) continue;
        const existing = Object.entries(data.actors).find(([, a]) => a.name.toLowerCase() === trimmed.toLowerCase());
        if (existing) {
            ids.push(existing[0]);
        } else {
            const id = String(data.nextId++);
            data.actors[id] = { name: trimmed };
            ids.push(id);
        }
    }
    saveActors(data);
    return ids;
}

const scrapers = [
    {
        name: 'TMDB',
        types: ['movies', 'shows'],
        disabled: () => !loadSettings().TMDB_API_KEY,
        search: async (title, year, type, season, episode) => {
            const key = loadSettings().TMDB_API_KEY;
            let endpoint = 'multi';
            if (type === 'movies') endpoint = 'movie';
            if (type === 'shows') endpoint = 'tv';

            let url = `https://api.themoviedb.org/3/search/${endpoint}?api_key=${key}&query=${encodeURIComponent(title)}&language=en-US&page=1`;
            if (year && type === 'movies') url += `&primary_release_year=${year}`;
            if (year && (type === 'shows')) url += `&first_air_date_year=${year}`;

            try {
                const res = await fetch(url);
                const data = await res.json();
                if (data.results && data.results.length > 0) {
                    let match = data.results[0];
                    const detailUrl = `https://api.themoviedb.org/3/${endpoint}/${match.id}?api_key=${key}&append_to_response=release_dates,content_ratings,credits`;
                    const detailRes = await fetch(detailUrl);
                    const detail = await detailRes.json();

                    let rating = 'NR';
                    if (endpoint === 'movie' && detail.release_dates?.results) {
                        const us = detail.release_dates.results.find(r => r.iso_3166_1 === 'US');
                        if (us && us.release_dates.length > 0) rating = us.release_dates.find(d => d.certification !== '')?.certification || 'NR';
                    } else if (endpoint === 'tv' && detail.content_ratings?.results) {
                        const us = detail.content_ratings.results.find(r => r.iso_3166_1 === 'US');
                        if (us && us.rating) rating = us.rating;
                    }

                    // Extract top cast names from credits
                    const castNames = detail.credits?.cast
                        ? detail.credits.cast.slice(0, 10).map(c => c.name)
                        : [];

                    let result = {
                        title: match.title || match.name,
                        year: (detail.release_date || detail.first_air_date)?.substring(0,4) || null,
                        releaseDate: detail.release_date || detail.first_air_date || null,
                        rating: rating,
                        genres: detail.genres ? detail.genres.map(g => g.name).join(', ') : 'Unknown',
                        plot: match.overview || "No summary available.",
                        posterUrl: match.poster_path ? `https://image.tmdb.org/t/p/w500${match.poster_path}` : null,
                        season: season,
                        episode: episode,
                        castNames: castNames
                    };

                    if ((type === 'shows') && season !== null && episode !== null) {
                        try {
                            const epRes = await fetch(`https://api.themoviedb.org/3/tv/${match.id}/season/${season}/episode/${episode}?api_key=${key}`);
                            const epData = await epRes.json();
                            if (epData && !epData.status_code) {
                                result.title = `${match.name} - S${String(season).padStart(2,'0')}E${String(episode).padStart(2,'0')}: ${epData.name}`;
                                result.plot = epData.overview || result.plot;
                                if (epData.still_path) result.posterUrl = `https://image.tmdb.org/t/p/w500${epData.still_path}`;
                                result.episodeName = epData.name;
                            }
                        } catch(e) {}
                    }
                    return result;
                }
                return null;
            } catch (err) { return null; }
        }
    },
    {
        name: 'iTunes',
        types: ['movies', 'shows'],
        disabled: () => false,
        search: async (title, year, type, season, episode) => {
            const mediaType = type === 'shows' ? 'tvShow' : 'movie';
            const searchTerm = year ? `${title} ${year}` : title;
            try {
                const fetchITunes = async (query) => {
                    const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=${mediaType}&limit=10`);
                    return (await res.json()).results || [];
                };
                let results = await fetchITunes(searchTerm);
                if (results.length === 0 && year) results = await fetchITunes(title);

                if (results.length > 0) {
                    let match = results[0];
                    if (year && mediaType === 'movie') {
                        const exact = results.find(r => r.releaseDate && Math.abs(parseInt(r.releaseDate.substring(0,4)) - parseInt(year)) <= 1);
                        if (exact) match = exact;
                        else return null;
                    }

                    let titleStr = match.trackName || match.collectionName;
                    if ((type === 'shows') && season !== null && episode !== null) {
                        titleStr = `${titleStr} - S${String(season).padStart(2,'0')}E${String(episode).padStart(2,'0')}`;
                    }

                    return {
                        title: titleStr,
                        year: match.releaseDate ? match.releaseDate.substring(0,4) : null,
                        releaseDate: match.releaseDate ? match.releaseDate.split('T')[0] : null,
                        rating: match.contentAdvisoryRating || 'NR',
                        genres: match.primaryGenreName || 'Unknown',
                        plot: match.longDescription || match.shortDescription || "No summary available.",
                        posterUrl: match.artworkUrl100 ? match.artworkUrl100.replace('100x100', '600x600') : null,
                        season: season,
                        episode: episode
                    };
                }
                return null;
            } catch (err) { return null; }
        }
    },
    {
        name: 'TVmaze',
        types: ['shows'],
        disabled: () => false,
        search: async (title, year, type, season, episode) => {
            try {
                const res = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(title)}`);
                const data = await res.json();
                if (data && data.length > 0) {
                    let match = data[0].show;
                    if (year) {
                        const exact = data.find(d => d.show.premiered && d.show.premiered.startsWith(year));
                        if (exact) match = exact.show;
                    }

                    let result = {
                        title: match.name,
                        year: match.premiered ? match.premiered.substring(0, 4) : null,
                        releaseDate: match.premiered || null,
                        rating: match.rating?.average ? `TV-${match.rating.average}` : 'NR',
                        genres: match.genres && match.genres.length > 0 ? match.genres.join(', ') : 'Unknown',
                        plot: match.summary ? match.summary.replace(/<[^>]*>?/gm, '') : "No summary available.",
                        posterUrl: match.image ? match.image.original || match.image.medium : null,
                        season: season,
                        episode: episode
                    };

                    if ((type === 'shows') && season !== null && episode !== null) {
                        try {
                            const epRes = await fetch(`https://api.tvmaze.com/shows/${match.id}/episodebynumber?season=${season}&number=${episode}`);
                            const epData = await epRes.json();
                            if (epData && epData.name) {
                                result.title = `${match.name} - S${String(season).padStart(2,'0')}E${String(episode).padStart(2,'0')}: ${epData.name}`;
                                result.plot = epData.summary ? epData.summary.replace(/<[^>]*>?/gm, '') : result.plot;
                                if (epData.image && epData.image.original) result.posterUrl = epData.image.original;
                                result.episodeName = epData.name;
                            }
                        } catch(e) {}
                    }
                    return result;
                }
                return null;
            } catch(e) { return null; }
        }
    },
    {
        name: 'Kitsu',
        types: ['anime', 'anime-movies'],
        disabled: () => false,
        search: async (title, year, type, season, episode) => {
            try {
                const url = `https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(title)}&page[limit]=5`;
                const res = await fetch(url, { headers: { 'Accept': 'application/vnd.api+json' } });
                const data = await res.json();
                if (!data.data || data.data.length === 0) return null;

                let match = data.data[0];
                if (year) {
                    const exact = data.data.find(d => d.attributes.startDate && d.attributes.startDate.startsWith(year));
                    if (exact) match = exact;
                }

                // Anime seasons are separate Kitsu entries linked by "sequel" relationships.
                // The title search lands on the Season 1 entry, so for S02+ walk the sequel
                // chain (season-1 hops) to reach the correct season's entry — otherwise every
                // season resolves to Season 1's metadata and episodes.
                if (season && season > 1) {
                    let currentId = match.id;
                    for (let s = 1; s < season; s++) {
                        try {
                            const relRes = await fetch(`https://kitsu.io/api/edge/media-relationships?filter[source_id]=${currentId}&filter[source_type]=Anime&filter[role]=sequel&include=destination`, { headers: { 'Accept': 'application/vnd.api+json' } });
                            const relData = await relRes.json();
                            const dest = (relData.included || []).find(i => i.type === 'anime');
                            if (!dest) break; // no further sequel found — keep the deepest entry
                            match = dest;
                            currentId = dest.id;
                        } catch(e) { break; }
                    }
                }

                const attr = match.attributes;
                const titleStr = attr.titles?.en || attr.titles?.en_jp || attr.canonicalTitle || title;
                const genres = [];
                try {
                    const genreRes = await fetch(`https://kitsu.io/api/edge/anime/${match.id}/genres`, { headers: { 'Accept': 'application/vnd.api+json' } });
                    const genreData = await genreRes.json();
                    if (genreData.data) genreData.data.forEach(g => genres.push(g.attributes.name));
                } catch(e) {}

                let resultTitle = titleStr;
                let plot = attr.synopsis || "No summary available.";
                let posterUrl = attr.posterImage ? (attr.posterImage.large || attr.posterImage.original || attr.posterImage.medium) : null;

                // Episode-level lookup. Each Kitsu season entry numbers its own episodes
                // from 1, so the filename's episode number maps directly onto the resolved entry.
                if (episode !== null) {
                    try {
                        const epRes = await fetch(`https://kitsu.io/api/edge/anime/${match.id}/episodes?filter[number]=${episode}&page[limit]=1`, { headers: { 'Accept': 'application/vnd.api+json' } });
                        const epData = await epRes.json();
                        if (epData.data && epData.data.length > 0) {
                            const ep = epData.data[0].attributes;
                            const epLabel = season ? `S${String(season).padStart(2,'0')}E${String(episode).padStart(2,'0')}` : `E${String(episode).padStart(2,'0')}`;
                            resultTitle = `${titleStr} - ${epLabel}${ep.titles?.en_jp || ep.canonicalTitle ? ': ' + (ep.titles?.en_jp || ep.canonicalTitle) : ''}`;
                            if (ep.synopsis) plot = ep.synopsis;
                            if (ep.thumbnail && ep.thumbnail.original) posterUrl = ep.thumbnail.original;
                        }
                    } catch(e) {}
                }

                return {
                    title: resultTitle,
                    year: attr.startDate ? attr.startDate.substring(0, 4) : null,
                    releaseDate: attr.startDate || null,
                    rating: attr.ageRating || 'NR',
                    genres: genres.length > 0 ? genres.join(', ') : 'Unknown',
                    plot: plot,
                    posterUrl: posterUrl,
                    source: 'Kitsu',
                    season: season,
                    episode: episode
                };
            } catch(e) { return null; }
        }
    }
];

async function processFileMeta(safeId, relFilePath, forceIndex = -1) {
    const metaPath = path.join(META_DIR, `${safeId}.meta`);
    const imgPath = path.join(META_DIR, `${safeId}.png`);

    let existingMeta = null;
    if (fs.existsSync(metaPath)) {
        try { existingMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) {}
        // Auto scans (forceIndex === -1) never overwrite existing metadata. A forced
        // manual scrape (an explicit scraper was chosen) re-scrapes and overwrites, even
        // if the file was already sourced — this is how corrections/refreshes happen.
        if (forceIndex === -1) return false;
    }

    const absPath = path.resolve(VIDEO_DIR, relFilePath);
    const dirInfo = getDirectoryType(path.dirname(absPath));
    const vType = dirInfo.type;

    if (vType === 'files') {
        // For files: generate clean title from filename, auto-tag actors
        const cleanTitle = cleanFilenameTitle(path.basename(relFilePath));
        if (!cleanTitle) return false;
        const meta = existingMeta || {};
        meta.title = cleanTitle;
        // Auto-tag actors from filename
        const fnNorm = path.basename(relFilePath).replace(path.extname(relFilePath), '').replace(/[._]/g, ' ').toLowerCase();
        const actorData = loadActors();
        if (!meta.cast) meta.cast = [];
        for (const [id, actor] of Object.entries(actorData.actors)) {
            if (meta.cast.includes(id)) continue;
            const actorLc = actor.name.toLowerCase();
            const re = new RegExp('(?:^|\\s)' + actorLc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:\\s|$)');
            if (re.test(fnNorm)) meta.cast.push(id);
        }
        fs.writeFileSync(metaPath, JSON.stringify(meta));
        return true;
    }

    let { title, year, season, episode } = parseFilename(path.basename(relFilePath));

    // Prefer the existing metadata title for re-scraping (user may have corrected it)
    if (existingMeta && existingMeta.title) {
        // Strip episode info like "Show - S01E05: Episode Name" to get the base title
        const metaTitle = existingMeta.title.replace(/\s*-\s*S\d+E\d+.*$/, '').trim();
        if (metaTitle.length >= 2) title = metaTitle;
        if (existingMeta.year) year = existingMeta.year;
    }

    // For shows/anime, filename may just be "S01E01.mkv" — derive title from parent folder
    if ((!title || title.length < 2) && (vType === 'shows' || vType === 'anime')) {
        const parentDir = path.basename(path.dirname(absPath));
        const parentParsed = parseFilename(parentDir + '.dummy');
        if (parentParsed.title && parentParsed.title.length >= 2) {
            title = parentParsed.title;
            if (!year && parentParsed.year) year = parentParsed.year;
        }
    }
    if (!title || title.length < 2) return false;

    let targets = [];
    if (forceIndex >= 0) {
        if (scrapers[forceIndex].disabled()) return false;
        targets = [scrapers[forceIndex]];
    } else {
        // Check global scraper preference for this type
        const settings = loadSettings();
        const pref = settings.scraperPrefs?.[vType];
        if (pref && pref !== 'auto') {
            const prefIdx = parseInt(pref);
            if (scrapers[prefIdx] && !scrapers[prefIdx].disabled() && scrapers[prefIdx].types.includes(vType)) {
                targets = [scrapers[prefIdx]];
            } else {
                targets = scrapers.filter(s => !s.disabled() && s.types.includes(vType));
            }
        } else {
            targets = scrapers.filter(s => !s.disabled() && s.types.includes(vType));
        }
    }

    for (const scraper of targets) {
        try {
            const scraped = await scraper.search(title, year, vType, season, episode);
            if (scraped) {
                // Register cast names as actors and store IDs
                if (scraped.castNames && scraped.castNames.length > 0) {
                    scraped.cast = registerActors(scraped.castNames);
                    delete scraped.castNames;
                }
                if (scraped.posterUrl) {
                    const imgRes = await fetch(scraped.posterUrl);
                    fs.writeFileSync(imgPath, Buffer.from(await imgRes.arrayBuffer()));
                } else if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
                fs.writeFileSync(metaPath, JSON.stringify(scraped));
                return true;
            }
        } catch (e) {}
    }
    return false;
}

async function processShowMeta(dirSafeId, showTitle, showYear, dirType) {
    const metaPath = path.join(META_DIR, `${dirSafeId}.meta`);
    const imgPath = path.join(META_DIR, `${dirSafeId}.png`);

    if (fs.existsSync(metaPath)) {
        try { return JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch(e) {}
    }

    if (!showTitle || showTitle.length < 2) return null;

    const searchType = dirType === 'anime' ? 'anime' : 'shows';
    const settings = loadSettings();
    const pref = settings.scraperPrefs?.[searchType];
    let targets;
    if (pref && pref !== 'auto') {
        const prefIdx = parseInt(pref);
        if (scrapers[prefIdx] && !scrapers[prefIdx].disabled() && scrapers[prefIdx].types.includes(searchType)) {
            targets = [scrapers[prefIdx]];
        } else {
            targets = scrapers.filter(s => !s.disabled() && s.types.includes(searchType));
        }
    } else {
        targets = scrapers.filter(s => !s.disabled() && s.types.includes(searchType));
    }
    for (const scraper of targets) {
        try {
            const result = await scraper.search(showTitle, showYear, searchType, null, null);
            if (result) {
                // Store show-level metadata (no season/episode)
                result.isShowMeta = true;
                if (result.posterUrl) {
                    const imgRes = await fetch(result.posterUrl);
                    fs.writeFileSync(imgPath, Buffer.from(await imgRes.arrayBuffer()));
                }
                fs.writeFileSync(metaPath, JSON.stringify(result));
                return result;
            }
        } catch(e) {}
    }
    return null;
}

module.exports = { scrapers, processFileMeta, processShowMeta };
