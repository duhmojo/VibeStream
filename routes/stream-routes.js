const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { VIDEO_DIR, resolveVideoPath } = require('../lib/config');
const { getMetadata } = require('../lib/ffmpeg');

// HLS session management
const hlsSessions = new Map();

let HWACCEL = process.env.HWACCEL; // 'nvenc', 'qsv', 'vaapi'

// Validate hardware acceleration at startup
console.log('[hwaccel] HWACCEL =', HWACCEL || 'not set (software encoding)');
if (HWACCEL === 'vaapi') {
    const { spawnSync } = require('child_process');
    const result = spawnSync('ffmpeg', [
        '-hide_banner', '-init_hw_device', 'vaapi=va:/dev/dri/renderD128',
        '-filter_hw_device', 'va', '-f', 'lavfi', '-i', 'nullsrc=s=64x64:d=0.1',
        '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-'
    ], { timeout: 10000, stdio: 'pipe' });
    const stderr = result.stderr?.toString() || '';
    if (stderr.includes('h264_vaapi')) {
        console.log('[hwaccel] VAAPI h264 encoding verified');
    } else {
        console.warn(`[hwaccel] VAAPI test failed (exit ${result.status}), falling back to software: ${stderr.split('\n').filter(Boolean).slice(-2).join(' ')}`);
        HWACCEL = null;
    }
}

/**
 * Escapes a string for use as a filename or argument in an FFmpeg filter.
 * FFmpeg filters have multiple layers of escaping. When using spawn (no shell),
 * we only need to escape for the FFmpeg filter parser itself.
 */
function escapeFilterArg(str) {
    return str
        .replace(/\\/g, '\\\\\\\\') // Backslashes need to be quadruple-escaped in some contexts, but at least double
        .replace(/'/g, "'\\\\''")   // This is actually for shell, but FFmpeg's subtitles filter is notoriously picky
        .replace(/:/g, '\\:')       // Colons separate filter arguments
        .replace(/,/g, '\\,')       // Commas separate filters
        .replace(/\[/g, '\\[')      // Brackets define links
        .replace(/\]/g, '\\]');
}

// More reliable escaping for the 'subtitles' filter specifically
function escapeSubtitlesPath(str) {
    // FFmpeg's subtitles filter is extremely sensitive. 
    // The most robust way is to escape backslashes, colons, commas, and brackets,
    // and then handle single quotes by escaping them for the filter parser.
    return str
        .replace(/\\/g, '/')   // Use forward slashes to avoid backslash hell
        .replace(/'/g, "'\\\\''") // Escape single quotes for the filter parser
        .replace(/:/g, '\\:')  // Escape colons (argument separator)
        .replace(/,/g, '\\,')  // Escape commas (filter separator)
        .replace(/\[/g, '\\[') // Escape brackets (link labels)
        .replace(/\]/g, '\\]');
}

function getHWAccelArgs(needsSoftwareFilter = false) {
    if (HWACCEL === 'nvenc') {
        return {
            input: needsSoftwareFilter ? ['-hwaccel', 'cuda'] : ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
            encoder: 'h264_nvenc',
            vf_suffix: needsSoftwareFilter ? [] : [],
            enc_flags: ['-delay', '0']
        };
    }
    if (HWACCEL === 'qsv') {
        return {
            input: ['-hwaccel', 'qsv', '-qsv_device', '/dev/dri/renderD128'],
            encoder: 'h264_qsv',
            vf_suffix: [],
            enc_flags: ['-async_depth', '1']
        };
    }
    if (HWACCEL === 'vaapi') {
        // Unified VAAPI pipeline: hardware-decode but DOWNLOAD frames to system memory
        // (note: no -hwaccel_output_format vaapi), run filters in software, then hwupload
        // for the GPU encode. Omitting -hwaccel_output_format is deliberate — it lets
        // ffmpeg gracefully fall back to software decode for codecs/pixel formats VAAPI
        // can't decode (e.g. 10-bit HEVC), which otherwise crash with
        // "Impossible to convert ... auto_scale" / "Function not implemented".
        return {
            input: ['-init_hw_device', 'vaapi=va:/dev/dri/renderD128', '-hwaccel', 'vaapi', '-hwaccel_device', 'va', '-filter_hw_device', 'va'],
            encoder: 'h264_vaapi',
            vf_suffix: [',format=nv12', ',hwupload'],
            enc_flags: []
        };
    }
    if (HWACCEL === 'videotoolbox') {
        if (needsSoftwareFilter) {
            return { input: [], encoder: 'libx264', vf_suffix: [], enc_flags: ['-preset', 'ultrafast', '-tune', 'zerolatency'] };
        }
        return {
            input: ['-hwaccel', 'videotoolbox'],
            encoder: 'h264_videotoolbox',
            vf_suffix: [],
            enc_flags: ['-realtime', '1']
        };
    }
    // Default: software encoding
    return { input: [], encoder: 'libx264', vf_suffix: [], enc_flags: ['-preset', 'ultrafast', '-tune', 'zerolatency'] };
}

function getQualityArgs(quality) {
    const profiles = {
        medium:   { w: 1280, br: ['-b:v', '2500k', '-maxrate', '2500k', '-bufsize', '5000k'] },
        low:      { w: 854,  br: ['-b:v', '1000k', '-maxrate', '1000k', '-bufsize', '2000k'] },
        ultralow: { w: 426,  br: ['-b:v', '400k', '-maxrate', '400k', '-bufsize', '800k'] },
        lowest:   { w: 256,  br: ['-b:v', '200k', '-maxrate', '200k', '-bufsize', '400k'] },
    };
    const p = profiles[quality];
    if (!p) return { vf: [], vfVaapi: [], br: [] };
    return {
        vf: ['-vf', `scale=w=min(${p.w}\\,iw):h=-2`],
        vfVaapi: ['-vf', `scale_vaapi=w=min(${p.w}\\,iw):h=-2:format=nv12`],
        br: p.br,
    };
}

function killSession(id, reason = 'unknown') {
    const session = hlsSessions.get(id);
    if (!session) return;
    console.log('[hls] KILL session', id.slice(0, 20), 'reason:', reason);
    session.ffmpeg.kill('SIGKILL');
    clearTimeout(session.cleanupTimer);
    
    const dir = session.tmpDir;
    setTimeout(() => {
        fs.rm(dir, { recursive: true, force: true }, () => {});
    }, 10000);
    
    hlsSessions.delete(id);
}

module.exports = function(app) {

// --- Piped stream (web player) ---

app.get('/stream/:id', async (req, res) => {
    const relPath = Buffer.from(req.params.id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath) return res.status(403).send('Access denied');
    const start = req.query.start || '0';
    const audioIndex = req.query.audio;
    const quality = req.query.quality || 'native';
    const enhance = req.query.enhance === '1';
    const subIndex = (req.query.sub && req.query.sub !== 'none') ? req.query.sub : undefined;
    const hasSubs = subIndex !== undefined;

    const { vf, vfVaapi, br } = getQualityArgs(quality);
    const isScaling = vf.length > 0;
    // Enhance and subtitle burn-in require the software-filter path (CPU filters / overlay)
    const { input: hwIn, encoder, vf_suffix, enc_flags } = getHWAccelArgs(enhance || hasSubs);
    const isSoftware = encoder === 'libx264' || enhance;
    const useVaapiScale = false; // VAAPI scales in software then hwuploads (see getHWAccelArgs)

    // Status 200 is actually safer for pure piped streams in Video.js
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'none'); // Tell browser NOT to try range requests on this pipe
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    let ffmpegArgs;
    if (quality === 'audio') {
        ffmpegArgs = ['-v', 'verbose', '-ss', start, '-i', filePath, '-map', `0:${audioIndex || 'a:0'}`, '-vn', '-c:a', 'aac', '-ac', '2', '-b:a', '128k', '-avoid_negative_ts', 'make_zero', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov', 'pipe:1'];
    } else {
        const scaleVf = useVaapiScale ? vfVaapi : vf;
        const hwSuffix = vf_suffix.length > 0 ? vf_suffix.join('') : '';

        // Build the video filter chain (software scale → enhance → subtitle burn-in → hwupload)
        let filterChain = [];
        if (isScaling) filterChain.push(scaleVf[1]);
        if (enhance) filterChain.push('hqdn3d=3:2:3:2', 'unsharp=5:5:0.8:3:3:0.4');

        let filterComplex = null;
        if (hasSubs) {
            let subTrack = null;
            try {
                const md = await getMetadata(filePath);
                subTrack = md.subTracks.find(s => s.index === parseInt(subIndex));
            } catch (e) {}
            const isImageSub = subTrack?.codec_name?.includes('pgs') || subTrack?.codec_name?.includes('dvd') || subTrack?.codec_name?.includes('vob');
            const offset = parseFloat(start);

            if (isImageSub) {
                // Bitmap subs (PGS/VOBSUB): overlay onto video, then hwupload (no-op for libx264)
                filterComplex = `[0:V:0]${filterChain.length > 0 ? filterChain.join(',') + ',' : ''}setpts=PTS-STARTPTS[v];[v][0:${subIndex}]overlay,setpts=PTS-STARTPTS${hwSuffix}[outv]`;
            } else {
                // Text subs: the subtitles filter reads the file by name (cwd set on spawn).
                if (offset > 0) filterChain.push(`setpts=PTS+(${offset}/TB)`);
                let relSub = 0;
                try {
                    const md = await getMetadata(filePath);
                    relSub = md.subTracks.findIndex(s => s.index === parseInt(subIndex));
                    if (relSub === -1) relSub = 0;
                } catch (e) {}
                const escapedName = escapeSubtitlesPath(path.basename(filePath));
                filterChain.push(`subtitles='${escapedName}':si=${relSub}:force_style='FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=1,Shadow=0'`);
                filterChain.push('setpts=PTS-STARTPTS');
            }
        }

        // Append hwupload/format suffix last (image-sub path already embedded it in filterComplex)
        if (vf_suffix.length > 0 && !filterComplex) {
            filterChain.push(...vf_suffix.map(s => s.replace(/^,/, '')));
        }

        const mapAndVf = filterComplex
            ? ['-filter_complex', filterComplex, '-map', '[outv]']
            : (filterChain.length > 0 ? ['-vf', filterChain.join(','), '-map', '0:V:0'] : ['-map', '0:V:0']);

        ffmpegArgs = [
            '-v', 'verbose',
            '-fflags', '+genpts+discardcorrupt',
            ...hwIn,
            // See HLS path: prevent VAAPI hardware-frames filtergraph reinit crash.
            ...(HWACCEL === 'vaapi' ? ['-reinit_filter', '0'] : []),
            '-ss', start,
            '-i', filePath,
            ...mapAndVf,
            '-map', `0:${audioIndex || 'a:0'}`,
            '-c:v', encoder,
            ...enc_flags,
            ...(isSoftware ? ['-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p'] : []),
            ...br,
            '-c:a', 'aac',
            '-ac', '2',
            '-af', 'aresample=async=1000',
            '-avoid_negative_ts', 'make_zero',
            '-f', 'mp4',
            '-movflags', 'frag_keyframe+empty_moov+separate_moof',
            'pipe:1'
        ];
    }
    console.log(`[stream] ffmpeg command: ffmpeg ${ffmpegArgs.join(' ')}`);
    console.log(`[stream] file=${path.basename(filePath)} quality=${quality} encoder=${encoder} hwaccel=${HWACCEL || 'none'}`);

    const ffmpeg = spawn('ffmpeg', ffmpegArgs, { cwd: path.dirname(filePath) });
    let bytesSent = 0;

    ffmpeg.stdout.on('data', (chunk) => {
        if (bytesSent === 0) console.log(`[stream] First data chunk sent (${chunk.length} bytes)`);
        bytesSent += chunk.length;
    });

    ffmpeg.stdout.pipe(res);

    let stderrBuf = '';
    ffmpeg.stderr.on('data', d => { 
        const msg = d.toString();
        stderrBuf += msg;
        if (msg.toLowerCase().includes('error') || msg.toLowerCase().includes('fatal')) {
            console.error(`[stream ffmpeg] ${msg.trim()}`);
        }
    });

    ffmpeg.on('close', (code, signal) => {
        console.log(`[stream] FFmpeg exited. Code: ${code}, Signal: ${signal}, Total Sent: ${(bytesSent / 1024 / 1024).toFixed(2)} MB`);
    });

    req.on('close', () => {
        if (ffmpeg.exitCode === null) {
            setTimeout(() => {
                if (ffmpeg.exitCode === null) {
                    ffmpeg.kill('SIGKILL');
                    console.log(`[stream] Client closed connection. Cleaned up FFmpeg.`);
                }
            }, 1000);
        }
    });
});

// --- HLS stream (native apps: iOS/tvOS) ---

app.get('/hls/:id/stream.m3u8', async (req, res) => {
    const id = req.params.id;
    const token = req.query.token || '';
    const start = req.query.start || '0';
    const audioIndex = req.query.audio || '1';
    const subIndex = (req.query.sub && req.query.sub !== 'none') ? req.query.sub : undefined;
    const quality = req.query.quality || 'native';

    const sessionKey = `${id}_${token}`;
    const enhanceHls = req.query.enhance === '1';
    const paramsKey = `${start}_${audioIndex}_${subIndex || 'none'}_${quality}_${enhanceHls ? 'enh' : ''}`;

    let session = hlsSessions.get(sessionKey);
    
    if (session) {
        if (session.paramsKey === paramsKey) {
            if (fs.existsSync(session.m3u8Path)) {
                let content = fs.readFileSync(session.m3u8Path, 'utf-8');
                if (content.includes('.m4s') || content.includes('.mp4')) {
                    if (session.done && !content.includes('#EXT-X-ENDLIST')) {
                        content += '\n#EXT-X-ENDLIST\n';
                    }
                    const rewritten = content.replace(/([^\s]+\.(m4s|mp4))/g, `$1?token=${encodeURIComponent(token)}`);
                    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
                    res.setHeader('Access-Control-Allow-Origin', '*');
                    return res.send(rewritten);
                }
            }
        } else {
            killSession(sessionKey, 'new-session-request');
            session = null;
        }
    }

    if (!session) {
        const relPath = Buffer.from(id, 'base64url').toString('utf-8');
        const filePath = resolveVideoPath(relPath);
        if (!filePath || !fs.existsSync(filePath)) {
            return res.status(404).send('Not found');
        }

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-'));
        const m3u8Path = path.join(tmpDir, 'stream.m3u8');
        const segPattern = path.join(tmpDir, 'seg%05d.m4s');
        const { vf, vfVaapi, br } = getQualityArgs(quality);
        const hlsEnhance = req.query.enhance === '1';
        const hasSubs = subIndex !== undefined;
        const isScaling = vf.length > 0;
        const { input: hwIn, encoder, vf_suffix, enc_flags } = getHWAccelArgs(hasSubs || hlsEnhance);
        const isNative = quality === 'native';
        const isVT = encoder === 'h264_videotoolbox';
        const useVaapiScale = false; // VAAPI scales in software then hwuploads (see getHWAccelArgs)

        const videoDir = path.dirname(filePath);
        const videoName = path.basename(filePath);

        let filterChain = [];
        if (isScaling) {
            // Use scale_vaapi when on full hw pipeline, software scale otherwise
            filterChain.push(useVaapiScale ? vfVaapi[1] : vf[1]);
        }
        if (hlsEnhance) {
            filterChain.push('hqdn3d=3:2:3:2', 'unsharp=5:5:0.8:3:3:0.4');
        }

        let filterComplex = null;
        if (subIndex !== undefined) {
            let subTrack = null;
            try {
                const metadata = await getMetadata(filePath);
                subTrack = metadata.subTracks.find(s => s.index === parseInt(subIndex));
            } catch (e) {}
            
            const isImageSub = subTrack?.codec_name?.includes('pgs') || subTrack?.codec_name?.includes('dvd') || subTrack?.codec_name?.includes('vob');
            const offset = parseFloat(start);

            if (isImageSub) {
                // For image-based subs (PGS), both streams are seeked by -ss input seeking.
                // No PTS shift is needed to align them. Append the hw upload suffix (e.g.
                // format=nv12,hwupload for VAAPI) so the encoder receives the right frames.
                const hwSuffix = vf_suffix.length > 0 ? vf_suffix.join('') : '';
                filterComplex = `[0:V:0]${filterChain.length > 0 ? filterChain.join(',') + ',' : ''}setpts=PTS-STARTPTS[v];[v][0:${subIndex}]overlay,setpts=PTS-STARTPTS${hwSuffix}[outv]`;
            } else {
                // For text subs (subtitles filter), the filter reads the file independently.
                // We MUST shift video PTS forward to align with the file's absolute timestamps.
                if (offset > 0) filterChain.push(`setpts=PTS+(${offset}/TB)`);

                let relativeSubIndex = 0;
                try {
                    const metadata = await getMetadata(filePath);
                    relativeSubIndex = metadata.subTracks.findIndex(s => s.index === parseInt(subIndex));
                    if (relativeSubIndex === -1) relativeSubIndex = 0;
                } catch (e) {}
                
                // Use robust escaping for the filename
                const escapedName = escapeSubtitlesPath(videoName);
                filterChain.push(`subtitles='${escapedName}':si=${relativeSubIndex}:force_style='FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=1,Shadow=0'`);
                
                // Shift back to 0 for the segmenter
                filterChain.push('setpts=PTS-STARTPTS');
            }
        } else if (filterChain.length > 0) {
            // No subtitles, just ensure timestamps are reset if we did scaling
            filterChain.push('setpts=PTS-STARTPTS');
        }

        // Add hardware upload/format filters LAST (skip if scale_vaapi already includes format=nv12)
        if (vf_suffix.length > 0 && !filterComplex && !useVaapiScale) {
            filterChain.push(...vf_suffix.map(s => s.replace(/^,/, '')));
        }

        const ffmpegArgs = [
            '-fflags', '+genpts+discardcorrupt',
            ...hwIn,
            // VAAPI can't reinit a hardware-frames filtergraph mid-stream; disabling
            // auto-reinit avoids "Failed to inject frame into filter network: Function
            // not implemented" when the source changes frame params early on.
            ...(HWACCEL === 'vaapi' ? ['-reinit_filter', '0'] : []),
            '-ss', start, // Input seeking
            '-i', filePath,
            ...(filterComplex ? ['-filter_complex', filterComplex, '-map', '[outv]'] : 
               (filterChain.length > 0 ? ['-vf', filterChain.join(','), '-map', '0:V:0'] : ['-map', '0:V:0'])),
            '-map', `0:${audioIndex}`,
            '-c:v', encoder,
            ...enc_flags,
            '-threads', '2',
            // Keyframe every 2s, aligned to segment boundaries, so the first segment after a
            // seek is independently decodable and ready fast (snappier seeking).
            '-force_key_frames', 'expr:gte(t,n_forced*2)',
            ...br,
            ...(isNative ? (isVT ? ['-q:v', '60'] : (encoder === 'libx264' ? ['-crf', '18'] : (encoder === 'h264_vaapi' ? ['-qp', '20'] : (encoder === 'h264_nvenc' ? ['-cq', '20'] : [])))) : []),
            '-c:a', 'aac', '-ac', '2', '-af', 'aresample=async=1000',
            '-avoid_negative_ts', 'make_zero',
            '-max_muxing_queue_size', '4096',
            '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
            '-hls_playlist_type', 'event',
            '-hls_segment_type', 'fmp4',
            '-hls_flags', 'independent_segments',
            '-hls_segment_filename', segPattern,
            m3u8Path
        ];

        console.log('[hls] starting transcode for:', id.slice(0, 12) + '...', 'seek=input', 'sub=' + (subIndex || 'none'));
        const ffmpeg = spawn('ffmpeg', ffmpegArgs, { cwd: videoDir });

        let lastTime = '00:00:00';
        ffmpeg.stderr.on('data', d => {
            const msg = d.toString();
            if (msg.includes('time=')) {
                const match = msg.match(/time=(\S+)/);
                if (match) lastTime = match[1];
            }
            if (msg.toLowerCase().includes('error') || msg.toLowerCase().includes('failed')) {
                console.error('[hls ffmpeg error]', msg.trim());
            }
        });

        session = { tmpDir, m3u8Path, ffmpeg, paramsKey, cleanupTimer: null, done: false };
        hlsSessions.set(sessionKey, session);

        ffmpeg.on('exit', (code) => {
            const s = hlsSessions.get(sessionKey);
            if (s && s.paramsKey === paramsKey) {
                s.done = true;
                console.log(`[hls] ffmpeg finished for ${id.slice(0, 12)}... at ${lastTime} (code ${code})`);
                if (code === 0 && fs.existsSync(m3u8Path)) {
                    try {
                        let content = fs.readFileSync(m3u8Path, 'utf-8');
                        if (!content.includes('#EXT-X-ENDLIST')) {
                            fs.appendFileSync(m3u8Path, '\n#EXT-X-ENDLIST\n');
                        }
                    } catch (e) {}
                }
            }
        });
    }

    const waitStart = Date.now();
    const waitForPlaylist = () => {
        const s = hlsSessions.get(sessionKey);
        if (!s || s.paramsKey !== paramsKey) return;

        if (fs.existsSync(s.m3u8Path)) {
            const content = fs.readFileSync(s.m3u8Path, 'utf-8');
            if (content.includes('.m4s') || content.includes('.mp4')) {
                let finalContent = content;
                if (s.done && !content.includes('#EXT-X-ENDLIST')) {
                    finalContent += '\n#EXT-X-ENDLIST\n';
                }
                const rewritten = finalContent.replace(/([^\s]+\.(m4s|mp4))/g, `$1?token=${encodeURIComponent(token)}`);
                res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
                res.setHeader('Access-Control-Allow-Origin', '*');
                return res.send(rewritten);
            }
        }
        
        if (s.done && !fs.existsSync(s.m3u8Path)) {
            return res.status(500).send('FFmpeg failed to start stream');
        }

        if (Date.now() - waitStart > 30000) {
            killSession(sessionKey, 'playlist-timeout');
            return res.status(504).send('Timeout waiting for stream to start');
        }
        setTimeout(waitForPlaylist, 200);
    };
    waitForPlaylist();
});

// Serve HLS segments
app.get('/hls/:id/:segment', (req, res) => {
    const id = req.params.id;
    const token = req.query.token || '';
    const sessionKey = `${id}_${token}`;
    
    const segName = req.params.segment.split('?')[0];
    const session = hlsSessions.get(sessionKey);
    if (!session) return res.status(404).send('Session expired');

    clearTimeout(session.cleanupTimer);
    session.cleanupTimer = setTimeout(() => killSession(sessionKey, 'inactivity-timeout'), 10 * 60 * 1000);

    const segPath = path.join(session.tmpDir, segName);
    if (!fs.existsSync(segPath)) return res.status(404).send('Segment not found');

    const ext = path.extname(segName);
    if (ext === '.m4s' || ext === '.mp4') res.setHeader('Content-Type', 'video/mp4');
    else res.setHeader('Content-Type', 'video/mp2t');

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(segPath);
});

// Stop HLS session (called by client on player exit)
app.delete('/hls/:id', (req, res) => {
    const id = req.params.id;
    const token = req.query.token || '';
    const sessionKey = `${id}_${token}`;

    if (hlsSessions.has(sessionKey)) {
        console.log('[hls] stopping', id.slice(0, 12) + '...');
        killSession(sessionKey, 'client-delete');
    }
    res.status(204).end();
});

// --- Subtitles ---

app.get('/subtitle/:id', (req, res) => {
    const relPath = Buffer.from(req.params.id, 'base64url').toString('utf-8');
    const filePath = resolveVideoPath(relPath);
    if (!filePath) return res.status(403).send('Access denied');
    const subIndex = req.query.sub;
    const start = req.query.start || '0';
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    const ffmpeg = spawn('ffmpeg', ['-ss', start, '-i', filePath, '-map', `0:${subIndex}`, '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1']);
    ffmpeg.stdout.pipe(res);
    req.on('close', () => ffmpeg.kill('SIGKILL'));
});

};
