const path = require('path');
const { exec } = require('child_process');

function getMetadata(filePath) {
    return new Promise((resolve) => {
        exec(`ffprobe -v error -print_format json -show_format -show_streams "${filePath}"`, (err, stdout) => {
            if (err) {
                console.warn(`ffprobe could not read ${path.basename(filePath)}. File may be corrupt or partial.`);
                return resolve({
                    duration: 0,
                    bit_rate: 0,
                    resolution: 'Unknown (Read Error)',
                    audioTracks: [],
                    subTracks: [],
                    error: true
                });
            }
            try {
                const data = JSON.parse(stdout);
                // Filter out attached pictures (thumbnails) to find the actual video stream
                const vid = data.streams?.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);

                const duration = parseFloat(data.format?.duration || vid?.duration || data.streams?.[0]?.duration || 0);
                const bit_rate = parseInt(data.format?.bit_rate || 0);

                resolve({
                    duration: isNaN(duration) ? 0 : duration,
                    bit_rate: isNaN(bit_rate) ? 0 : bit_rate,
                    resolution: vid ? `${vid.width}x${vid.height}` : 'Unknown',
                    audioTracks: data.streams?.filter(s => s.codec_type === 'audio') || [],
                    subTracks: data.streams?.filter(s => s.codec_type === 'subtitle') || []
                });
            } catch (e) {
                resolve({ duration: 0, bit_rate: 0, resolution: 'Parse Error', audioTracks: [], subTracks: [], error: true });
            }
        });
    });
}

module.exports = { getMetadata };
