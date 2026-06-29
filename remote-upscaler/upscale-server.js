#!/usr/bin/env node
// VibeStream Remote Upscaler — runs on a GPU-equipped Windows/Linux machine
// Usage: node upscale-server.js
// Config via environment or config.json in same directory

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const os = require('os');
const crypto = require('crypto');

// --- Logging ---
function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function logErr(msg) { console.error(`[${new Date().toISOString()}] ERROR: ${msg}`); }

// Catch stray EPIPE errors from killed child process pipes — don't crash the server
process.on('uncaughtException', (err) => {
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
        log(`Caught stray pipe error: ${err.code}`);
        return;
    }
    logErr(`Uncaught exception: ${err.stack || err.message}`);
    process.exit(1);
});

// Load config
let config = { port: 7800, token: '', realesrganPath: 'realesrgan-ncnn-vulkan', ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', tileSize: 0 };
const configPath = path.join(__dirname, 'config.json');
if (fs.existsSync(configPath)) {
    try { Object.assign(config, JSON.parse(fs.readFileSync(configPath, 'utf8'))); } catch(e) { logErr('Bad config.json: ' + e.message); }
}
config.port = parseInt(process.env.UPSCALE_PORT || config.port);
config.token = process.env.UPSCALE_TOKEN || config.token;
config.realesrganPath = process.env.REALESRGAN_PATH || config.realesrganPath;
config.ffmpegPath = process.env.FFMPEG_PATH || config.ffmpegPath || 'ffmpeg';
config.ffprobePath = process.env.FFPROBE_PATH || config.ffprobePath || 'ffprobe';

// Check for portable ffmpeg in same directory
// Check for portable binaries in same directory
const localFfmpeg = path.join(__dirname, 'ffmpeg.exe');
const localFfprobe = path.join(__dirname, 'ffprobe.exe');
const localPython = path.join(__dirname, 'python', 'python.exe');
const upscalePy = path.join(__dirname, 'upscale.py');
if (config.ffmpegPath === 'ffmpeg' && fs.existsSync(localFfmpeg)) config.ffmpegPath = localFfmpeg;
if (config.ffprobePath === 'ffprobe' && fs.existsSync(localFfprobe)) config.ffprobePath = localFfprobe;

// Resolve python path — embedded Python needs site-packages added manually
let pythonPath = fs.existsSync(localPython) ? localPython : null;
if (!pythonPath) { try { execSync('python -c "print(1)"', { stdio: 'ignore', timeout: 5000 }); pythonPath = 'python'; } catch(e) {} }
log(`Python binary: ${pythonPath || 'NOT FOUND'} (exists=${pythonPath ? fs.existsSync(pythonPath) : false})`);

// Find site-packages — embedded Python puts it in different places
const pythonDir = path.join(__dirname, 'python');
const siteCandidates = [
    path.join(pythonDir, 'Lib', 'site-packages'),
    path.join(pythonDir, 'lib', 'site-packages'),
    path.join(pythonDir, 'site-packages'),
];
const pythonSitePackages = siteCandidates.find(p => fs.existsSync(p)) || '';
if (pythonSitePackages) log(`Python site-packages: ${pythonSitePackages}`);
else log(`WARNING: No site-packages found in candidates: ${siteCandidates.join(', ')}`);

const pythonEnv = { ...process.env, PYTHONPATH: pythonSitePackages, PATH: pythonDir + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH || '') };
if (pythonPath) {
    try {
        const out = execSync(`"${pythonPath}" -c "import torch, cv2, numpy; print('OK cuda=' + str(torch.cuda.is_available()))"`, { timeout: 15000, env: pythonEnv, encoding: 'utf8' }).trim();
        log(`Python deps: ${out}`);
    } catch(e) {
        log(`WARNING: Python found but deps not importable: ${e.stderr ? e.stderr.toString().split('\n').pop() : e.message.split('\n')[0]}`);
        if (pythonSitePackages) {
            try { const dirs = fs.readdirSync(pythonSitePackages).slice(0, 20); log(`site-packages contents: ${dirs.join(', ')}`); } catch(e2) {}
        }
        pythonPath = null;
    }
}
// Check upscale.py exists
if (pythonPath && !fs.existsSync(upscalePy)) { log(`WARNING: upscale.py not found at ${upscalePy}`); pythonPath = null; }

if (!config.token) {
    config.token = crypto.randomBytes(16).toString('hex');
    log(`No token configured — generated one: ${config.token}`);
    log(`Save this in config.json or set UPSCALE_TOKEN env var`);
}

// Check dependencies
function checkBinary(bin) {
    try { execSync(`"${bin}" -version`, { stdio: 'ignore', timeout: 5000 }); return true; } catch(e) { return false; }
}
const hasFfmpeg = checkBinary(config.ffmpegPath);
const hasFfprobe = checkBinary(config.ffprobePath);
const hasUpscaler = !!pythonPath;
log(`Dependencies: ffmpeg=${hasFfmpeg ? 'OK' : 'MISSING'} ffprobe=${hasFfprobe ? 'OK' : 'MISSING'} upscaler=${hasUpscaler ? 'OK (Python+CUDA)' : 'MISSING'}`);

// Scan weights directory for available models
function scanModels() {
    const weightsDir = path.join(__dirname, 'weights');
    if (!fs.existsSync(weightsDir)) return [];
    const knownInfo = {
        'RealESRGAN_x4plus':            { label: 'RealESRGAN x4+ (Quality)', arch: 'RRDBNet', desc: 'Best general-purpose quality, slower' },
        'RealESRGAN_x4plus_anime_6B':   { label: 'RealESRGAN x4+ Anime', arch: 'RRDBNet', desc: 'Optimized for anime/cartoon content' },
        'realesr-animevideov3':         { label: 'Real-ESRGAN Anime Video v3', arch: 'SRVGGNet', desc: 'Fast, designed for anime video' },
        '4x-UltraSharp':               { label: '4x UltraSharp', arch: 'RRDBNet', desc: 'Community favorite, very sharp output' },
        '4x-UltraMix_Balanced':        { label: '4x UltraMix Balanced', arch: 'RRDBNet', desc: 'Balanced between sharpness and smoothness' },
        '4x_Remacri':                   { label: '4x Remacri', arch: 'RRDBNet', desc: 'Excellent for photorealistic content' },
    };
    return fs.readdirSync(weightsDir)
        .filter(f => f.endsWith('.pth'))
        .map(f => {
            const name = f.replace('.pth', '');
            const info = knownInfo[name] || {};
            const sizeMB = Math.round(fs.statSync(path.join(weightsDir, f)).size / 1024 / 1024);
            return { name, label: info.label || name, arch: info.arch || 'auto', desc: info.desc || '', sizeMB };
        });
}

// Active jobs
const jobs = {}; // jobId -> { status, progress, detail, outputPath, error, startTime }

function auth(req) {
    const t = req.headers['x-upscale-token'] || new URL(req.url, 'http://localhost').searchParams.get('token');
    return t === config.token;
}

const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'x-upscale-token, content-type');
    if (req.method === 'OPTIONS') { res.writeHead(200); return res.end(); }

    const url = new URL(req.url, 'http://localhost');
    log(`${req.method} ${url.pathname}`);

    if (!auth(req)) {
        log(`Unauthorized request from ${req.socket.remoteAddress}`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }

    // GET /status — check if server is alive + capabilities + available models
    if (req.method === 'GET' && url.pathname === '/status') {
        const models = scanModels();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, realesrgan: hasUpscaler, ffmpeg: hasFfmpeg, ffprobe: hasFfprobe, jobs: Object.keys(jobs).length, models }));
    }

    // GET /job/:id — poll job status
    if (req.method === 'GET' && url.pathname.startsWith('/job/')) {
        const parts = url.pathname.split('/');
        const jobId = parts[2];
        if (parts.length === 3) {
            const job = jobs[jobId];
            if (!job) { res.writeHead(404); return res.end(JSON.stringify({ error: 'Not found' })); }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: job.status, progress: job.progress, detail: job.detail, error: job.error || null }));
        }
    }

    // GET /job/:id/download — download completed file
    if (req.method === 'GET' && url.pathname.match(/^\/job\/[^/]+\/download$/)) {
        const jobId = url.pathname.split('/')[2];
        const job = jobs[jobId];
        if (!job || job.status !== 'complete' || !job.outputPath) {
            res.writeHead(404);
            return res.end(JSON.stringify({ error: 'Not ready' }));
        }
        log(`Job ${jobId}: downloading result ${path.basename(job.outputPath)}`);
        const stat = fs.statSync(job.outputPath);
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': stat.size,
            'Content-Disposition': `attachment; filename="${path.basename(job.outputPath)}"`
        });
        const stream = fs.createReadStream(job.outputPath);
        stream.pipe(res);
        stream.on('end', () => {
            log(`Job ${jobId}: download complete, cleaning up`);
            try { fs.rmSync(job.tmpDir, { recursive: true, force: true }); } catch(e) {}
            delete jobs[jobId];
        });
        return;
    }

    // POST /job/:id/cancel — cancel a running job
    if (req.method === 'POST' && url.pathname.match(/^\/job\/[^/]+\/cancel$/)) {
        const jobId = url.pathname.split('/')[2];
        const job = jobs[jobId];
        if (job) {
            log(`Job ${jobId}: cancelling...`);
            job.cancelled = true;
            job.status = 'cancelled';
            job.detail = 'Cancelled';
            if (job.proc) {
                try {
                    if (typeof job.proc.kill === 'function') job.proc.kill('SIGKILL');
                } catch(e) {}
            }
            // Delay cleanup to let processes exit and handlers finish
            setTimeout(() => {
                try { if (job.tmpDir) fs.rmSync(job.tmpDir, { recursive: true, force: true }); } catch(e) {}
                delete jobs[jobId];
                log(`Job ${jobId}: cleaned up`);
            }, 3000);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
    }

    // POST /upscale — upload file and start upscaling
    if (req.method === 'POST' && url.pathname === '/upscale') {
        if (!hasFfmpeg || !hasFfprobe) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'ffmpeg/ffprobe not found on remote upscaler' }));
        }
        if (!hasUpscaler) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Real-ESRGAN Python/CUDA not found — run setup.bat' }));
        }

        const scale = url.searchParams.get('scale') || '2';
        const model = url.searchParams.get('model') || 'realesr-animevideov3';
        const modelWeights = path.join(__dirname, 'weights', model + '.pth');
        if (!fs.existsSync(modelWeights)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Model "${model}" not found in weights/` }));
        }
        const origName = url.searchParams.get('filename') || 'input.mp4';
        const keepSize = url.searchParams.get('keepSize') === 'true';

        const jobId = crypto.randomBytes(8).toString('hex');
        const workDir = path.join(__dirname, 'jobs');
        const tmpDir = path.join(workDir, jobId);
        fs.mkdirSync(tmpDir, { recursive: true });

        const inputPath = path.join(tmpDir, origName);
        const framesDir = path.join(tmpDir, 'frames');
        const upscaledDir = path.join(tmpDir, 'upscaled');
        const ext = path.extname(origName);
        const base = path.basename(origName, ext);
        const outputPath = path.join(tmpDir, `${base}_upscaled${ext}`);

        fs.mkdirSync(framesDir);
        fs.mkdirSync(upscaledDir);

        log(`Job ${jobId}: started — ${origName} (scale=${scale}, model=${model}, keepSize=${keepSize})`);
        log(`Job ${jobId}: input  → ${inputPath}`);
        log(`Job ${jobId}: frames → ${framesDir}`);
        log(`Job ${jobId}: upscaled → ${upscaledDir}`);
        log(`Job ${jobId}: output → ${outputPath}`);
        jobs[jobId] = { status: 'uploading', progress: 0, detail: 'Receiving file...', tmpDir, outputPath, startTime: Date.now() };

        // Receive uploaded file
        const writer = fs.createWriteStream(inputPath);
        const contentLength = parseInt(req.headers['content-length'] || '0');
        let received = 0;

        req.on('data', chunk => {
            received += chunk.length;
            writer.write(chunk);
            if (contentLength > 0) {
                jobs[jobId].progress = Math.round((received / contentLength) * 10);
                jobs[jobId].detail = `Receiving: ${Math.round(received / 1024 / 1024)}MB / ${Math.round(contentLength / 1024 / 1024)}MB`;
            }
        });

        req.on('end', () => {
            writer.end();
            log(`Job ${jobId}: upload complete (${Math.round(received / 1024 / 1024)}MB)`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jobId }));

            processUpscale(jobId, inputPath, framesDir, upscaledDir, outputPath, scale, model, keepSize);
        });

        req.on('error', () => {
            writer.destroy();
            logErr(`Job ${jobId}: upload error`);
            jobs[jobId].status = 'error';
            jobs[jobId].error = 'Upload failed';
            scheduleCleanup(jobId, 60000);
        });
        return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
});

function scheduleCleanup(jobId, delay) {
    setTimeout(() => {
        const job = jobs[jobId];
        if (job) {
            log(`Job ${jobId}: cleaning up (status=${job.status})`);
            try { if (job.tmpDir) fs.rmSync(job.tmpDir, { recursive: true, force: true }); } catch(e) {}
            delete jobs[jobId];
        }
    }, delay);
}

async function processUpscale(jobId, inputPath, framesDir, upscaledDir, outputPath, scale, model, keepSize) {
    const job = jobs[jobId];
    try {
        // Probe video: frame count, resolution, fps
        const probeRes = await runProbe(inputPath, ['-select_streams', 'v:0', '-count_packets',
            '-show_entries', 'stream=nb_read_packets,width,height,r_frame_rate', '-of', 'csv=p=0']);
        const probeParts = probeRes.trim().split(',');
        // csv output: width,height,r_frame_rate,nb_read_packets
        const origWidth = parseInt(probeParts[0]) || 0;
        const origHeight = parseInt(probeParts[1]) || 0;
        const fpsRaw = probeParts[2] || '24';
        const frameCount = parseInt(probeParts[3]) || 0;
        const fpsParts = fpsRaw.split('/');
        const fps = fpsParts.length === 2 ? (parseInt(fpsParts[0]) / parseInt(fpsParts[1])) : parseFloat(fpsRaw) || 24;

        if (frameCount < 1 || origWidth < 1) throw new Error('Could not probe video (frames=' + frameCount + ', w=' + origWidth + ')');

        // Calculate output dimensions
        const outWidth = keepSize ? origWidth : origWidth * scale;
        const outHeight = keepSize ? origHeight : origHeight * scale;

        log(`Job ${jobId}: ${origWidth}x${origHeight} @ ${fps.toFixed(2)}fps, ${frameCount} frames → ${outWidth}x${outHeight} (model=${model}, keepSize=${keepSize})`);

        function formatEta(ms) {
            if (!ms || ms < 0 || !isFinite(ms)) return '';
            const s = Math.round(ms / 1000);
            if (s < 60) return `~${s}s left`;
            const m = Math.floor(s / 60);
            const rem = s % 60;
            if (m < 60) return `~${m}m${rem > 0 ? rem + 's' : ''} left`;
            const h = Math.floor(m / 60);
            return `~${h}h${m % 60}m left`;
        }

        // ---- Piped pipeline: ffmpeg decode → python upscale → ffmpeg encode ----
        job.status = 'upscaling';
        job.detail = 'Starting AI upscale pipeline...';
        const pipeStart = Date.now();

        // Python upscaler in pipe mode — reads raw RGB from stdin, writes raw RGB to stdout
        const pyScale = keepSize ? 1 : scale;
        const pyArgs = [upscalePy, '--pipe', '-W', String(origWidth), '-H', String(origHeight),
                        '-s', String(pyScale), '-n', model, '--frames', String(frameCount)];
        log(`Job ${jobId}: pipeline: ffmpeg decode → python (${model}) → ffmpeg encode`);
        log(`Job ${jobId}: python cmd: ${pythonPath} ${pyArgs.join(' ')}`);

        // The python output frame size (after model 4x + optional downscale)
        const pyOutWidth = pyScale < 4 ? origWidth * pyScale : origWidth * 4;
        const pyOutHeight = pyScale < 4 ? origHeight * pyScale : origHeight * 4;

        // Encoder may further resize if keepSize and pyScale produced larger output
        const encVf = keepSize ? ['-vf', `scale=${origWidth}:${origHeight}:flags=lanczos`] : [];

        await new Promise((resolve, reject) => {
            // 1. FFmpeg decoder: video → raw RGB24 to stdout
            const decoder = spawn(config.ffmpegPath, [
                '-i', inputPath,
                '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-vsync', '0',
                'pipe:1'
            ], { stdio: ['ignore', 'pipe', 'pipe'] });

            // 2. Python upscaler: raw RGB24 stdin → raw RGB24 stdout
            const upscaler = spawn(pythonPath, pyArgs, {
                env: pythonEnv,
                stdio: ['pipe', 'pipe', 'pipe']
            });

            // 3. FFmpeg encoder: raw RGB24 stdin → output file (+ audio/subs from original)
            const encoder = spawn(config.ffmpegPath, [
                '-f', 'rawvideo', '-pix_fmt', 'rgb24',
                '-s', `${pyOutWidth}x${pyOutHeight}`,
                '-framerate', String(fps),
                '-i', 'pipe:0',
                '-i', inputPath,
                '-map', '0:v:0', '-map', '1:a?', '-map', '1:s?',
                ...encVf,
                '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p',
                '-c:a', 'copy', '-c:s', 'copy',
                '-y', outputPath
            ], { stdio: ['pipe', 'ignore', 'pipe'] });

            // Swallow EPIPE/errors on every stream in the pipeline
            const swallow = (s) => { if (s) s.on('error', () => {}); };
            swallow(decoder.stdout); swallow(decoder.stderr); swallow(decoder.stdin);
            swallow(upscaler.stdout); swallow(upscaler.stderr); swallow(upscaler.stdin);
            swallow(encoder.stdout); swallow(encoder.stderr); swallow(encoder.stdin);

            // Pipe: decoder stdout → upscaler stdin → upscaler stdout → encoder stdin
            decoder.stdout.pipe(upscaler.stdin);
            upscaler.stdout.pipe(encoder.stdin);

            // Store all procs for cancel — unpipe before kill to prevent EPIPE
            job.proc = { decoder, upscaler, encoder,
                kill: (sig) => {
                    try { decoder.stdout.unpipe(); } catch(e) {}
                    try { upscaler.stdout.unpipe(); } catch(e) {}
                    try { decoder.stdin && decoder.stdin.destroy(); } catch(e) {}
                    try { upscaler.stdin.destroy(); } catch(e) {}
                    try { encoder.stdin.destroy(); } catch(e) {}
                    try { decoder.kill(sig); } catch(e) {}
                    try { upscaler.kill(sig); } catch(e) {}
                    try { encoder.kill(sig); } catch(e) {}
                }
            };

            // Suppress decoder stderr
            decoder.stderr.on('data', () => {});

            // Handle python stderr (progress output goes to stderr)
            let lastLog = 0;
            const handlePyOutput = (d) => {
                const lines = d.toString().split('\n');
                for (const str of lines) {
                    const trimmed = str.trim();
                    if (!trimmed) continue;
                    const m = trimmed.match(/PROGRESS:\s*([\d.]+)%\s*(\d+)\/(\d+)\s*ETA:(\d+)s(?:\s*FPS:([\d.]+))?/);
                    if (m) {
                        const pct = parseFloat(m[1]);
                        const done = parseInt(m[2]);
                        const total = parseInt(m[3]);
                        const etaSec = parseInt(m[4]);
                        const pyFps = m[5] ? parseFloat(m[5]) : 0;
                        job.progress = Math.round(pct);
                        job.detail = `Upscaling: ${pct.toFixed(1)}% — ${done}/${total} frames` +
                            (pyFps > 0 ? ` (${pyFps.toFixed(1)} fps, ${formatEta(etaSec * 1000)})` : ` (${formatEta(etaSec * 1000)})`);
                        const now = Date.now();
                        if (now - lastLog > 10000) { log(`Job ${jobId}: ${pct.toFixed(1)}% ${done}/${total} ${pyFps.toFixed(1)} fps ${formatEta(etaSec * 1000)}`); lastLog = now; }
                    } else if (trimmed.startsWith('DONE:') || trimmed.startsWith('DEVICE:') || trimmed.startsWith('ARCH:') ||
                               trimmed.startsWith('MODEL:') || trimmed.startsWith('PIPE:') || trimmed.startsWith('WARMUP:')) {
                        log(`Job ${jobId}: ${trimmed}`);
                    } else if (trimmed.startsWith('ERROR:') || trimmed.startsWith('WARNING:')) {
                        log(`Job ${jobId}: ${trimmed}`);
                    }
                }
            };
            // In pipe mode, all Python print() output goes to stderr
            upscaler.stderr.on('data', handlePyOutput);

            // Encoder stderr for encoding progress
            encoder.stderr.on('data', d => {
                const m = d.toString().match(/frame=\s*(\d+)/);
                if (m) {
                    const frame = parseInt(m[1]);
                    // Don't override upscale progress — encoder is faster and trails behind
                }
            });

            let finished = 0;
            let rejected = false;

            const checkDone = (label, code) => {
                if (code !== 0 && code !== null) {
                    log(`Job ${jobId}: ${label} exited with code ${code}`);
                }
                finished++;
                if (finished === 3) resolve();
            };

            const failPipeline = (err) => {
                if (rejected) return;
                rejected = true;
                try { decoder.kill(); } catch(e) {}
                try { upscaler.kill(); } catch(e) {}
                try { encoder.kill(); } catch(e) {}
                reject(err);
            };

            decoder.on('close', (code) => {
                if (job.cancelled || rejected) { checkDone('decoder', 0); return; }
                if (code !== 0 && code !== null) failPipeline(new Error('Decoder failed (code ' + code + ')'));
                else checkDone('decoder', code);
            });
            upscaler.on('close', (code) => {
                if (job.cancelled || rejected) { checkDone('upscaler', 0); return; }
                if (code !== 0 && code !== null) failPipeline(new Error('Upscaler failed (code ' + code + ')'));
                else checkDone('upscaler', code);
            });
            encoder.on('close', (code) => {
                if (job.cancelled || rejected) { checkDone('encoder', 0); return; }
                if (code !== 0 && code !== null) failPipeline(new Error('Encoder failed (code ' + code + ')'));
                else checkDone('encoder', code);
            });
            decoder.on('error', (e) => { if (!job.cancelled) failPipeline(e); });
            upscaler.on('error', (e) => { if (!job.cancelled) failPipeline(e); });
            encoder.on('error', (e) => { if (!job.cancelled) failPipeline(e); });
        });

        const pipeElapsed = Math.round((Date.now() - pipeStart) / 1000);
        log(`Job ${jobId}: pipeline complete in ${pipeElapsed}s`);

        // Cleanup temp dirs (may be empty since we piped, but just in case)
        try { fs.rmSync(framesDir, { recursive: true, force: true }); } catch(e) {}
        try { fs.rmSync(upscaledDir, { recursive: true, force: true }); } catch(e) {}

        job.status = 'complete';
        job.progress = 100;
        job.detail = 'Ready for download';
        delete job.proc;

        const elapsed = Math.round((Date.now() - job.startTime) / 1000);
        log(`Job ${jobId}: complete in ${elapsed}s`);

        // Auto-cleanup after 1 hour if not downloaded
        scheduleCleanup(jobId, 3600000);

    } catch(e) {
        if (job.cancelled) {
            log(`Job ${jobId}: cancelled (pipeline stopped)`);
            return;
        }
        job.status = 'error';
        job.error = e.message;
        job.detail = 'Failed';
        delete job.proc;
        logErr(`Job ${jobId}: ${e.message}`);
        // Keep failed jobs visible for 5 minutes, then cleanup
        scheduleCleanup(jobId, 300000);
    }
}

function runProbe(filePath, args) {
    return new Promise((resolve, reject) => {
        const proc = spawn(config.ffprobePath, ['-v', 'error', ...args, filePath]);
        let out = '';
        proc.stdout.on('data', d => out += d);
        proc.on('close', code => code === 0 ? resolve(out) : reject(new Error('ffprobe failed (code ' + code + ')')));
        proc.on('error', reject);
    });
}

server.listen(config.port, () => {
    log(`VibeStream Remote Upscaler listening on port ${config.port}`);
    log(`Python: ${pythonPath || 'NOT FOUND'}`);
    log(`Real-ESRGAN: ${hasUpscaler ? 'OK (CUDA)' : 'NOT FOUND — run setup.bat'}`);
    log(`FFmpeg: ${config.ffmpegPath}`);
    log(`FFprobe: ${config.ffprobePath}`);
    log(`Jobs directory: ${path.join(__dirname, 'jobs')}`);
});
