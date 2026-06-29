const fs = require('fs');
const https = require('https');
const express = require('express');
const { VIDEO_DIR, META_DIR, PORT } = require('./lib/config');
const { certsExist, generateCert, loadCerts } = require('./lib/tls');
const { authMiddleware } = require('./lib/auth');

const HTTPS_PORT = parseInt(process.env.HTTPS_PORT, 10) || 443;

const app = express();

// Simple CORS middleware
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE, PUT');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, Authorization');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
});

app.use(express.json());
app.use('/meta', express.static(META_DIR));

// Serve SVG logo as favicon
app.get('/favicon.ico', (req, res) => {
    const { getLogoSVG } = require('./lib/theme');
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(getLogoSVG(32));
});

// Auth middleware
app.use(authMiddleware);

// Mount routes
require('./routes/auth-routes')(app);
require('./routes/settings-routes')(app);
require('./routes/api-routes')(app);
require('./routes/native-api-routes')(app);
require('./routes/download-routes')(app);
require('./routes/extension-routes')(app);
require('./routes/stream-routes')(app);
require('./routes/player-page')(app);
require('./routes/library-page')(app);

// Always start HTTP
const httpServer = app.listen(PORT, () =>
    console.log(`HTTP server running at http://localhost:${PORT}`)
);

// Always start HTTPS (auto-generate self-signed cert if needed)
let httpsServer;
try {
    if (!certsExist()) {
        console.log('No TLS certificates found, generating self-signed cert...');
        generateCert();
    }
    const tlsOptions = loadCerts();
    httpsServer = https.createServer(tlsOptions, app).listen(HTTPS_PORT, () =>
        console.log(`HTTPS server running at https://localhost:${HTTPS_PORT}`)
    );
} catch (e) {
    console.error(`Failed to start HTTPS server: ${e.message}`);
}

// Graceful shutdown
function shutdown(signal) {
    console.log(`${signal} received, shutting down...`);
    let closed = 0;
    const total = httpsServer ? 2 : 1;
    const done = () => { if (++closed >= total) process.exit(0); };

    httpServer.close(done);
    if (httpsServer) httpsServer.close(done);

    setTimeout(() => {
        console.log('Forcing exit');
        process.exit(0);
    }, 5000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
