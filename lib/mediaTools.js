import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import webp from 'node-webpmux';

/**
 * Detect whether a WebP buffer is animated by scanning RIFF chunks for ANIM/ANMF.
 */
export function isAnimatedWebpBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return false;
  }
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourCC = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (fourCC === 'ANIM' || fourCC === 'ANMF') return true;
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  return false;
}

/**
 * Extract view-once media node from a raw WhatsApp message (without unwrapping viewOnce first).
 * Supports viewOnceMessage, viewOnceMessageV2, viewOnceMessageV2Extension, and inline viewOnce=true flag.
 */
export function extractViewOnceMedia(msg, insideViewOnce = false, depth = 0) {
  if (!msg || typeof msg !== 'object' || depth > 8) return null;

  for (const voKey of ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']) {
    if (msg[voKey]?.message) {
      const found = extractViewOnceMedia(msg[voKey].message, true, depth + 1);
      if (found) return found;
    }
  }

  for (const wrapKey of [
    'ephemeralMessage',
    'deviceSentMessage',
    'documentWithCaptionMessage',
    'editedMessage',
    'associatedChildMessage',
    'groupStatusMessage',
    'groupStatusMessageV2'
  ]) {
    if (msg[wrapKey]?.message) {
      const found = extractViewOnceMedia(msg[wrapKey].message, insideViewOnce, depth + 1);
      if (found) return found;
    }
  }

  for (const t of ['imageMessage', 'videoMessage', 'audioMessage']) {
    const node = msg[t];
    if (node && typeof node === 'object' && (insideViewOnce || node.viewOnce === true)) {
      return { type: t, node };
    }
  }

  return null;
}

/**
 * Convert any WhatsApp sticker (static, animated, or Sound Sticker with opus audio)
 * into PNG (static without audio) or MP4 (animated or with audio).
 */
export async function stickerToMedia({
  webpBuffer,
  opusBuffer = null,
  tempDir,
  execFileAsync,
  forceVideo = false
}) {
  if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length === 0) {
    throw new Error('Buffer stiker kosong atau tidak valid.');
  }

  const animated = isAnimatedWebpBuffer(webpBuffer);
  const hasAudio = Buffer.isBuffer(opusBuffer) && opusBuffer.length > 0;
  const id = crypto.randomBytes(6).toString('hex');
  const inWebp = path.join(tempDir, `s2m_${id}.webp`);
  const outPng = path.join(tempDir, `s2m_${id}.png`);
  const inAudio = path.join(tempDir, `s2m_${id}.ogg`);
  const outMp4 = path.join(tempDir, `s2m_${id}.mp4`);
  const framesDir = path.join(tempDir, `s2m_frames_${id}`);
  const concatFile = path.join(tempDir, `s2m_concat_${id}.txt`);

  const cleanup = async () => {
    for (const f of [inWebp, outPng, inAudio, outMp4, concatFile]) {
      try { await fs.unlink(f); } catch {}
    }
    try { await fs.rm(framesDir, { recursive: true, force: true }); } catch {}
  };

  try {
    await fs.writeFile(inWebp, webpBuffer);

    // 1. Static sticker without audio (and not forced to video) -> PNG
    if (!animated && !hasAudio && !forceVideo) {
      await execFileAsync('ffmpeg', ['-y', '-i', inWebp, outPng], { timeout: 30_000 });
      const pngBuf = await fs.readFile(outPng);
      return { kind: 'image', buffer: pngBuf, mimetype: 'image/png', hasAudio: false };
    }

    if (hasAudio) {
      await fs.writeFile(inAudio, opusBuffer);
    }

    // 2. Static sticker with audio (or forceVideo) -> loop static image into MP4
    if (!animated) {
      await execFileAsync('ffmpeg', ['-y', '-i', inWebp, outPng], { timeout: 30_000 });
      const args = hasAudio
        ? [
            '-y', '-loop', '1', '-i', outPng, '-i', inAudio,
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            '-c:v', 'libx264', '-tune', 'stillimage', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart',
            outMp4
          ]
        : [
            '-y', '-loop', '1', '-t', '3', '-i', outPng,
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            outMp4
          ];
      await execFileAsync('ffmpeg', args, { timeout: 60_000 });
      const mp4Buf = await fs.readFile(outMp4);
      return { kind: 'video', buffer: mp4Buf, mimetype: 'video/mp4', hasAudio };
    }

    // 3. Animated WebP -> demux frames via node-webpmux (reliable across all FFmpeg builds)
    await fs.mkdir(framesDir, { recursive: true });
    const img = new webp.Image();
    await img.load(inWebp);
    await img.demux({ path: framesDir, prefix: 'frame_', buffers: false });

    const frameMeta = Array.isArray(img.frames) ? img.frames : [];
    const dirEntries = (await fs.readdir(framesDir))
      .filter((f) => f.endsWith('.webp'))
      .sort((a, b) => {
        const na = parseInt(a.replace(/\D/g, ''), 10) || 0;
        const nb = parseInt(b.replace(/\D/g, ''), 10) || 0;
        return na - nb;
      });

    if (dirEntries.length === 0) {
      throw new Error('Tidak dapat mengekstrak frame dari stiker animasi.');
    }

    // Convert each frame webp -> png and build ffmpeg concat list with original frame delays
    const concatLines = [];
    for (let i = 0; i < dirEntries.length; i++) {
      const fWebp = path.join(framesDir, dirEntries[i]);
      const fPng = path.join(framesDir, `f_${String(i).padStart(5, '0')}.png`);
      await execFileAsync('ffmpeg', ['-y', '-i', fWebp, fPng], { timeout: 15_000 });
      const delayMs = Number(frameMeta[i]?.delay || 100);
      const durSec = Math.max(0.02, delayMs / 1000).toFixed(4);
      concatLines.push(`file '${fPng.replace(/'/g, "'\\''")}'`);
      concatLines.push(`duration ${durSec}`);
    }
    // Repeat last frame per ffmpeg concat demuxer requirement
    const lastPng = path.join(framesDir, `f_${String(dirEntries.length - 1).padStart(5, '0')}.png`);
    concatLines.push(`file '${lastPng.replace(/'/g, "'\\''")}'`);
    await fs.writeFile(concatFile, concatLines.join('\n'), 'utf8');

    const vidArgs = hasAudio
      ? [
          '-y', '-f', 'concat', '-safe', '0', '-i', concatFile,
          '-i', inAudio,
          '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast',
          '-c:a', 'aac', '-b:a', '128k',
          '-shortest', '-movflags', '+faststart',
          outMp4
        ]
      : [
          '-y', '-f', 'concat', '-safe', '0', '-i', concatFile,
          '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast',
          '-an', '-movflags', '+faststart',
          outMp4
        ];

    await execFileAsync('ffmpeg', vidArgs, { timeout: 120_000 });
    const mp4Buf = await fs.readFile(outMp4);
    return { kind: 'video', buffer: mp4Buf, mimetype: 'video/mp4', hasAudio };
  } finally {
    await cleanup();
  }
}
