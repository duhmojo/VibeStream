const crypto = require('crypto');
const { loadSettings, loadAccess, isDeviceAuthorized, streamTokenFromSecret } = require('./settings');

// --- Native JWT Implementation ---
function signJWT(payload, secret) {
    const header = Buffer.from(JSON.stringify({alg: 'HS256', typ: 'JWT'})).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    return `${header}.${body}.${signature}`;
}

function verifyJWT(token, secret) {
    try {
        const [header, body, signature] = token.split('.');
        const expectedSig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
        if (signature !== expectedSig) return null;
        return JSON.parse(Buffer.from(body, 'base64url').toString('utf-8'));
    } catch (e) { return null; }
}

function parseCookies(req) {
    const list = {};
    const rc = req.headers.cookie;
    if (rc) rc.split(';').forEach(cookie => {
        const parts = cookie.split('=');
        list[parts.shift().trim()] = decodeURI(parts.join('='));
    });
    return list;
}

// --- Auth Middleware ---
const pendingLogins = {};

function authMiddleware(req, res, next) {
    if (req.method === 'OPTIONS') return next();
    if (req.path === '/login' || req.path === '/api/auth/verify' || req.path === '/api/auth/register' || req.path === '/api/auth/extension' || req.path.startsWith('/meta/') || req.path === '/extension/vibestream-extension.zip') return next();

    const cookies = parseCookies(req);
    // Support Authorization: Bearer <token> (for browser extensions / API clients)
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    const token = bearerToken || cookies.token || req.query.token;

    if (token) {
        const settings = loadSettings();
        const decoded = verifyJWT(token, settings.JWT_SECRET);
        if (decoded && decoded.deviceCode) {
            const access = loadAccess();
            if (isDeviceAuthorized(access, decoded.deviceCode)) {
                req.deviceCode = decoded.deviceCode;
                return next();
            }
        }
    }

    // Fallback: stream token in URL (for Chromecast/AirPlay)
    const tk = req.query.tk;
    if (tk) {
        const access = loadAccess();
        const device = access.devices.find(d => d.streamSecret && streamTokenFromSecret(d.streamSecret) === tk);
        if (device) {
            req.deviceCode = device.code;
            return next();
        }
    }

    // Strict redirect targeting: Only bounce top-level navigation, not background asset requests
    const isNavigationRequest = req.path === '/' || req.path.startsWith('/settings') || req.path.startsWith('/player/');
    if (isNavigationRequest) {
        return res.redirect('/login');
    }

    return res.status(401).send('Unauthorized');
}

module.exports = { signJWT, verifyJWT, parseCookies, pendingLogins, authMiddleware };
