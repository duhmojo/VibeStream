// VibeStream Extension — Content Script
// Scans pages for downloadable video links and <video> sources

const VIDEO_EXTENSIONS = /\.(mp4|mkv|avi|mov|webm|m4v|wmv|flv|mpg|mpeg|ts)(\?|#|$)/i;
const IGNORE_DOMAINS = /\.(gif|jpg|jpeg|png|svg|ico|css|js|woff|ttf)(\?|#|$)/i;

function scanForVideos() {
    const found = new Map(); // url -> { url, title, source, pageUrl, detail }
    const pageUrl = location.href;

    // 1. <video> and <source> elements
    document.querySelectorAll('video, video source, audio source').forEach(el => {
        const src = el.src || el.currentSrc;
        if (!src) return;
        const video = el.tagName === 'VIDEO' ? el : el.closest('video');
        if (src.startsWith('blob:')) {
            // Blob URLs can't be downloaded directly — use page URL for yt-dlp extraction
            if (!found.has('page:' + pageUrl)) {
                const detail = buildDetail(pageUrl, video);
                found.set('page:' + pageUrl, {
                    url: pageUrl,
                    title: document.title.replace(/\s*[-|].*$/, '').substring(0, 100) || 'Video',
                    source: 'video (via page)',
                    detail,
                    pageUrl
                });
            }
        } else if (src.startsWith('http')) {
            const detail = buildDetail(src, video);
            found.set(src, {
                url: src,
                title: guessTitle(src, el),
                source: 'video element',
                detail,
                pageUrl
            });
        }
    });

    // 2. Direct links to video files
    document.querySelectorAll('a[href]').forEach(a => {
        const href = a.href;
        if (href && VIDEO_EXTENSIONS.test(href) && !IGNORE_DOMAINS.test(href)) {
            const text = a.textContent.trim().substring(0, 100);
            const detail = buildDetail(href, null);
            found.set(href, {
                url: href,
                title: (text && text.length > 2) ? text : guessTitle(href),
                source: 'link',
                detail,
                pageUrl
            });
        }
    });

    // 3. YouTube / video site embeds
    document.querySelectorAll('iframe[src]').forEach(iframe => {
        const src = iframe.src;
        if (/youtube\.com\/embed\/([^?/]+)/.test(src)) {
            const id = src.match(/youtube\.com\/embed\/([^?/]+)/)[1];
            const ytUrl = 'https://www.youtube.com/watch?v=' + id;
            found.set(ytUrl, {
                url: ytUrl,
                title: iframe.title || 'YouTube Video',
                source: 'youtube embed'
            });
        }
    });

    // 4. YouTube watch page (if we're on YouTube)
    if (location.hostname.includes('youtube.com') && location.pathname === '/watch') {
        const url = location.href.split('&list=')[0]; // strip playlist params
        const titleEl = document.querySelector('h1.ytd-watch-metadata yt-formatted-string, #info-contents h1');
        found.set(url, {
            url: url,
            title: titleEl ? titleEl.textContent.trim() : document.title.replace(' - YouTube', ''),
            source: 'youtube page'
        });
    }

    return Array.from(found.values());
}

function buildDetail(url, videoEl) {
    const parts = [];

    // Quality from URL path (e.g. 480p, 720p, 1080p)
    const qualMatch = url.match(/(\d{3,4})p/i);
    if (qualMatch) parts.push(qualMatch[0]);

    // Video element dimensions and duration
    if (videoEl) {
        const w = videoEl.videoWidth || videoEl.width;
        const h = videoEl.videoHeight || videoEl.height;
        if (w && h) parts.push(`${w}x${h}`);
        else if (h) parts.push(`${h}p`);

        const dur = videoEl.duration;
        if (dur && isFinite(dur)) {
            const m = Math.floor(dur / 60);
            const s = Math.floor(dur % 60).toString().padStart(2, '0');
            if (m >= 60) {
                const h = Math.floor(m / 60);
                parts.push(`${h}:${(m % 60).toString().padStart(2, '0')}:${s}`);
            } else {
                parts.push(`${m}:${s}`);
            }
        }
    }

    // File extension
    const extMatch = url.match(/\.(mp4|mkv|avi|mov|webm|m4v|wmv|flv|ts)(\?|#|$)/i);
    if (extMatch) parts.push(extMatch[1].toUpperCase());

    // Hostname
    try { parts.push(new URL(url).hostname.replace(/^www\./, '')); } catch {}

    return parts.join(' · ');
}

function guessTitle(url, el) {
    // Try to extract a readable name from the URL
    try {
        const pathname = new URL(url).pathname;
        const filename = decodeURIComponent(pathname.split('/').pop());
        if (filename && filename.length > 3) {
            return filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
        }
    } catch(e) {}
    // Fallback to page title
    return document.title.substring(0, 80);
}

// Scan on load and report count
function reportCount() {
    const videos = scanForVideos();
    chrome.runtime.sendMessage({ type: 'videoCount', count: videos.length });
}

// Listen for scan requests from popup
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'scanVideos') {
        sendResponse({ videos: scanForVideos() });
    }
});

// Initial scan after a short delay (let dynamic content load)
setTimeout(reportCount, 1500);

// Re-scan on significant DOM changes
let scanTimeout = null;
const observer = new MutationObserver(() => {
    if (scanTimeout) clearTimeout(scanTimeout);
    scanTimeout = setTimeout(reportCount, 2000);
});
observer.observe(document.body, { childList: true, subtree: true });
