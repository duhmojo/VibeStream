// --- SVG Logo Template ---
const getLogoSVG = (size = 40) => `
<svg width="${size}" height="${size}" viewBox="0 0 100 100" fill="none" xmlns="http://www.w3.org/2000/svg" style="vertical-align: middle;">
    <circle cx="50" cy="50" r="45" stroke="#38bdf8" stroke-width="6"/>
    <path d="M38 30 L72 50 L38 70 Z" fill="#10b981"/>
    <path d="M15 50 Q 50 15 85 50 T 15 50" stroke="#38bdf8" stroke-width="3" fill="none" opacity="0.4"/>
</svg>`;

const getPlaceholderSVG = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 90" style="width:60%;height:60%;opacity:0.3;"><rect x="10" y="20" width="100" height="60" rx="4" fill="none" stroke="currentColor" stroke-width="3"/><polygon points="50,38 70,50 50,62" fill="currentColor"/><rect x="15" y="10" width="12" height="14" rx="1" fill="currentColor" opacity="0.5"/><rect x="33" y="10" width="12" height="14" rx="1" fill="currentColor" opacity="0.5"/><rect x="51" y="10" width="12" height="14" rx="1" fill="currentColor" opacity="0.5"/><rect x="69" y="10" width="12" height="14" rx="1" fill="currentColor" opacity="0.5"/><rect x="87" y="10" width="12" height="14" rx="1" fill="currentColor" opacity="0.5"/></svg>`;

// --- Theme CSS Generator ---
const getThemeCSS = () => `
    :root, [data-theme="dark"] {
        --bg: #0f172a;
        --card: #1e293b;
        --border: #334155;
        --text: #f8fafc;
        --muted: #94a3b8;
        --accent: #38bdf8;
        --folder: #facc15;
    }
    [data-theme="light"] {
        --bg: #f1f5f9;
        --card: #ffffff;
        --border: #cbd5e1;
        --text: #0f172a;
        --muted: #475569;
        --accent: #0369a1;
        --folder: #b45309;
    }
    [data-theme="ocean"] {
        --bg: #020c1b;
        --card: #112240;
        --border: #1d3a6e;
        --text: #ccd6f6;
        --muted: #8892b0;
        --accent: #64ffda;
        --folder: #f4a261;
    }
    [data-theme="forest"] {
        --bg: #0f1a14;
        --card: #1a2e22;
        --border: #2d4a3a;
        --text: #ecfdf5;
        --muted: #86efac;
        --accent: #10b981;
        --folder: #fbbf24;
    }
`;

const getThemeInitScript = (serverTheme) => `
    <script>
        (function() {
            const theme = '${serverTheme || 'dark'}';
            document.body.setAttribute('data-theme', theme);
        })();
    </script>
`;

module.exports = { getThemeCSS, getThemeInitScript, getLogoSVG, getPlaceholderSVG };
