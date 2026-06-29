const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { DATA_DIR } = require('./config');

const CERTS_DIR = path.join(DATA_DIR, 'certs');
const CERT_PATH = path.join(CERTS_DIR, 'cert.pem');
const KEY_PATH = path.join(CERTS_DIR, 'key.pem');

function certsExist() {
    return fs.existsSync(CERT_PATH) && fs.existsSync(KEY_PATH);
}

function generateCert(hosts = []) {
    if (!fs.existsSync(CERTS_DIR)) fs.mkdirSync(CERTS_DIR, { recursive: true });

    // Default SANs if none provided
    if (!hosts.length) hosts = ['localhost', '127.0.0.1'];

    // Build SAN entries
    const sans = [];
    hosts.forEach(h => {
        const trimmed = h.trim();
        if (!trimmed) return;
        // IP address or hostname?
        if (/^[\d.]+$/.test(trimmed) || trimmed.includes(':')) {
            sans.push(`IP:${trimmed}`);
        } else {
            sans.push(`DNS:${trimmed}`);
        }
    });

    const cn = hosts[0].trim();
    const sanStr = sans.join(',');

    // Use openssl to generate self-signed cert (available in node:22-slim)
    const opensslConf = path.join(CERTS_DIR, 'openssl.cnf');
    fs.writeFileSync(opensslConf, `[req]
distinguished_name = req_dn
x509_extensions = v3_req
prompt = no

[req_dn]
CN = ${cn}

[v3_req]
subjectAltName = ${sanStr}
basicConstraints = CA:TRUE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
`);

    execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout "${KEY_PATH}" -out "${CERT_PATH}" -days 3650 -config "${opensslConf}"`, {
        stdio: 'pipe'
    });

    fs.unlinkSync(opensslConf);
    console.log(`TLS certificate generated for: ${hosts.join(', ')}`);
    return { cert: CERT_PATH, key: KEY_PATH };
}

function loadCerts() {
    return {
        cert: fs.readFileSync(CERT_PATH),
        key: fs.readFileSync(KEY_PATH),
    };
}

function getCertInfo() {
    if (!certsExist()) return null;
    try {
        const out = execSync(`openssl x509 -in "${CERT_PATH}" -noout -subject -enddate -ext subjectAltName 2>/dev/null`, { encoding: 'utf-8' });
        return out.trim();
    } catch {
        return 'Unable to read certificate info';
    }
}

module.exports = { CERT_PATH, KEY_PATH, certsExist, generateCert, loadCerts, getCertInfo };
