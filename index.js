import * as baileys from '@whiskeysockets/baileys';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadContentFromMessage,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import { createRequire } from 'node:module';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import webp from 'node-webpmux';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { loadEnv } from './lib/env.js';
import { stickerToMedia, extractViewOnceMedia } from './lib/mediaTools.js';
import { loadProtectedModules } from './loader.js';

loadEnv();
const { handleShiroAI, startScheduler, recoverOnBoot } = await loadProtectedModules();

const require = createRequire(import.meta.url);
const {
  patchBaileysSoundStickerProto,
  sendSoundStickerMedia,
  extractAudioFromMessage,
  normalizeAudioMessageMedia,
  cacheSoundStickerAudio,
  lookupSoundStickerAudio
} = require('./lib/soundSticker.cjs');
patchBaileysSoundStickerProto(baileys);

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PHONE_NUMBER = (process.env.WA_PHONE || '6283177652579').replace(/\D/g, '');
const OWNER_NUMBERS = new Set(['6282112439625', PHONE_NUMBER]);
const ALLOWED_PREFIXES = ['!', '.', '#', '/', '$', '%', '&', '*', '-', '+', '~'];
const CONFIG_PATH = path.join(__dirname, 'config.json');
const SESSION_DIR = path.join(__dirname, 'session');
const TEMP_DIR = path.join(__dirname, 'tmp');
const STICKER_PACK = 'WhatsApp';
const STICKER_AUTHOR = 'ShiroBot 2026';

const COOLDOWN_MS = 4000;
const MAX_MEDIA_MB = 64;
const MAX_CONCURRENT_DOWNLOADS = 2;
const MAX_SENDVN_PER_HOUR = 5;

const YT_REGEX = /^(https?:\/\/)?(www\.|m\.|music\.)?(youtube\.com\/(watch\?v=|shorts\/|live\/)|youtu\.be\/)[\w-]{6,}/i;
const IG_REGEX = /^(https?:\/\/)?(www\.)?instagram\.com\/(p|reel|reels|tv|stories)\/[\w.-]+/i;
const FB_REGEX = /^(https?:\/\/)?(www\.|m\.|web\.)?(facebook\.com|fb\.watch)\/\S+/i;

const logger = pino({ level: 'silent' });
const cooldownMap = new Map();
const sentMessageIds = new Set();
const WA_BROWSER_MODE = String(process.env.WA_BROWSER || 'web').trim().toLowerCase() === 'android' ? 'android' : 'web';
const viewOnceCache = new Map(); // msgId -> { vo, rawMsg, ts }
const blockedViewOnceIds = new Set(); // msgId blocked by WhatsApp (<unavailable type="view_once">)

function markBlockedViewOnce(id) {
  if (!id) return;
  blockedViewOnceIds.add(id);
  if (blockedViewOnceIds.size > 300) {
    const oldest = blockedViewOnceIds.values().next().value;
    if (oldest) blockedViewOnceIds.delete(oldest);
  }
}

function hasDownloadableMedia(node) {
  return Boolean(node && node.mediaKey && (node.url || node.directPath));
}

function cacheIncomingViewOnce(rawMsg) {
  const id = rawMsg?.key?.id;
  if (!id || !rawMsg.message) return null;
  const vo = extractViewOnceMedia(rawMsg.message);
  if (!vo) return null;
  if (hasDownloadableMedia(vo.node)) {
    viewOnceCache.set(id, { vo, rawMsg, ts: Date.now() });
    if (viewOnceCache.size > 300) {
      const oldestKey = viewOnceCache.keys().next().value;
      if (oldestKey) viewOnceCache.delete(oldestKey);
    }
  }
  return vo;
}
const sendVnTimestamps = [];
let activeDownloads = 0;
let activeSock = null;
let schedulerInitialized = false;

await fs.mkdir(TEMP_DIR, { recursive: true });
await fs.mkdir(SESSION_DIR, { recursive: true });

let botConfig = { prefix: '!', selfMode: false, autoRvoGroups: [] };
async function loadConfig() {
  try {
    const raw = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));
    if (raw && typeof raw === 'object') {
      if (ALLOWED_PREFIXES.includes(raw.prefix)) botConfig.prefix = raw.prefix;
      if (typeof raw.selfMode === 'boolean') botConfig.selfMode = raw.selfMode;
      if (Array.isArray(raw.autoRvoGroups)) {
        botConfig.autoRvoGroups = [...new Set(raw.autoRvoGroups.filter((g) => typeof g === 'string' && g.endsWith('@g.us')))];
      }
    }
  } catch {
    await saveConfig();
  }
}
async function saveConfig() {
  try {
    await fs.writeFile(CONFIG_PATH, JSON.stringify(botConfig, null, 2), 'utf8');
  } catch (err) {
    console.error('[CONFIG SAVE ERROR]', err.message);
  }
}
await loadConfig();

const shirosimple = {
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  randDelay: (min = 300, max = 850) => shirosimple.wait(Math.floor(Math.random() * (max - min + 1)) + min),
};

function formatRuntime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${d}d ${h}h ${m}m`;
}

function trackSent(sent) {
  const id = sent?.key?.id;
  if (!id) return;
  sentMessageIds.add(id);
  setTimeout(() => sentMessageIds.delete(id), 60_000);
}

async function safeSend(sock, jid, content, options = {}, presence = 'composing') {
  try {
    await sock.sendPresenceUpdate(presence, jid);
    await shirosimple.randDelay();
  } catch {
    // ignore presence errors
  }
  const sent = await sock.sendMessage(jid, content, options);
  trackSent(sent);
  try {
    await sock.sendPresenceUpdate('paused', jid);
  } catch {
    // ignore
  }
  return sent;
}

function unwrapMessage(msg) {
  let m = msg;
  while (m) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else break;
  }
  return m || {};
}

function extractText(m) {
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function buildStickerExif(packname, author) {
  const json = {
    'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
    'sticker-pack-name': packname,
    'sticker-pack-publisher': author,
    emojis: ['✨']
  };
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  exifAttr.writeUIntLE(jsonBuf.length, 14, 4);
  return Buffer.concat([exifAttr, jsonBuf]);
}

async function addExifToWebp(webpPath, packname, author) {
  const img = new webp.Image();
  await img.load(webpPath);
  img.exif = buildStickerExif(packname, author);
  return await img.save(null);
}

async function cleanupFiles(...files) {
  for (const f of files) {
    if (!f) continue;
    try { await fs.unlink(f); } catch {}
  }
}

function getQuotedOrSelfMedia(rawMsg, unwrapped, allowedTypes) {
  for (const t of allowedTypes) {
    if (unwrapped[t]) return { msg: rawMsg, type: t, node: unwrapped[t] };
  }
  const ctx = unwrapped.extendedTextMessage?.contextInfo;
  const quoted = ctx?.quotedMessage ? unwrapMessage(ctx.quotedMessage) : null;
  if (quoted) {
    const quotedKey = {
      remoteJid: rawMsg.key.remoteJid,
      id: ctx.stanzaId || rawMsg.key.id,
      participant: ctx.participant,
      fromMe: false,
    };
    for (const t of allowedTypes) {
      if (quoted[t]) return { msg: { key: quotedKey, message: { [t]: quoted[t] } }, type: t, node: quoted[t] };
    }
  }
  return null;
}

async function downloadMediaWithRetry(sock, found) {
  const mediaType = found.type.replace(/Message$/, '');
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const stream = await downloadContentFromMessage(found.node, mediaType);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (buf.length > 0) return buf;
    } catch (err) {
      lastErr = err;
      await shirosimple.wait(600 * attempt);
    }
  }
  try {
    return await downloadMediaMessage(
      found.msg,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
  } catch (err) {
    throw lastErr || err;
  }
}

async function handleSticker(sock, rawMsg, unwrapped, jid, crop = false) {
  const found = getQuotedOrSelfMedia(rawMsg, unwrapped, ['imageMessage', 'videoMessage']);
  if (!found) {
    const p = botConfig.prefix;
    await safeSend(sock, jid, {
      text: `Kirim/reply gambar, video, atau GIF dengan *${p}s* (rasio asli) atau *${p}s.crop* (1:1).`
    }, { quoted: rawMsg });
    return;
  }

  const isVideo = found.type === 'videoMessage';
  const videoSeconds = Number(found.node?.seconds || 0);
  if (isVideo && videoSeconds > 65) {
    await safeSend(sock, jid, {
      text: 'Durasi video/GIF maksimal 1 menit (60 detik) untuk stiker.'
    }, { quoted: rawMsg });
    return;
  }

  const id = crypto.randomBytes(6).toString('hex');
  const inPath = path.join(TEMP_DIR, `stk_${id}.${isVideo ? 'mp4' : 'jpg'}`);
  const outPath = path.join(TEMP_DIR, `stk_${id}.webp`);
  const opusPath = path.join(TEMP_DIR, `stk_${id}.ogg`);

  try {
    const buffer = await downloadMediaWithRetry(sock, found);
    if (!buffer || buffer.length === 0) throw new Error('Gagal mengunduh media.');
    if (buffer.length > 25 * 1024 * 1024) {
      await safeSend(sock, jid, { text: 'Ukuran media terlalu besar (maks 25 MB).' }, { quoted: rawMsg });
      return;
    }

    await fs.writeFile(inPath, buffer);

    const scaleFilter = crop
      ? 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512'
      : 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';

    if (!isVideo) {
      await execFileAsync('ffmpeg', [
        '-y', '-i', inPath,
        '-vf', scaleFilter,
        '-vcodec', 'libwebp',
        '-lossless', '0',
        '-compression_level', '4',
        '-q:v', '75',
        outPath
      ], { timeout: 60_000 });
      const webpWithExif = await addExifToWebp(outPath, STICKER_PACK, STICKER_AUTHOR);
      await safeSend(sock, jid, { sticker: webpWithExif }, { quoted: rawMsg });
    } else {
      // Probe actual duration & audio stream via ffprobe (more reliable than WA metadata)
      let probedDuration = videoSeconds;
      let hasAudio = false;
      try {
        const { stdout: probeJson } = await execFileAsync('ffprobe', [
          '-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', inPath
        ], { timeout: 10_000 });
        const parsed = JSON.parse(probeJson || '{}');
        const fmtDur = Number(parsed?.format?.duration || 0);
        if (Number.isFinite(fmtDur) && fmtDur > 0) probedDuration = fmtDur;
        const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
        hasAudio = streams.some((s) => s && s.codec_type === 'audio');
      } catch {
        hasAudio = false;
      }

      if (probedDuration > 65) {
        await safeSend(sock, jid, {
          text: 'Durasi video/GIF maksimal 1 menit (60 detik) untuk stiker.'
        }, { quoted: rawMsg });
        return;
      }

      const maxDuration = Math.min(60, Math.max(1, Math.ceil(probedDuration || 1)));
      const isLong = maxDuration > 9;
      const maxWebpBytes = 850 * 1024;

      // Multi-tier presets matching ShiroBotDcv4 so 1s-60s animated stickers stay under WhatsApp limit
      const presets = !isLong
        ? [
            { scale: 320, fps: 15, q: 55 },
            { scale: 256, fps: 10, q: 35 },
            { scale: 224, fps: 7, q: 24 }
          ]
        : maxDuration <= 25
          ? [
              { scale: 256, fps: 10, q: 32 },
              { scale: 224, fps: 7, q: 24 },
              { scale: 192, fps: 5, q: 18 }
            ]
          : [
              { scale: 256, fps: 6, q: 25 },
              { scale: 224, fps: 5, q: 20 },
              { scale: 192, fps: 4, q: 18 }
            ];

      let usedScale = presets[0].scale;
      for (let i = 0; i < presets.length; i++) {
        const { scale, fps, q } = presets[i];
        usedScale = scale;
        const animFilter = crop
          ? `scale=${scale}:${scale}:force_original_aspect_ratio=increase,crop=${scale}:${scale},fps=${fps}`
          : `scale='min(${scale},iw)':'min(${scale},ih)':force_original_aspect_ratio=decrease,fps=${fps},pad=${scale}:${scale}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

        await execFileAsync('ffmpeg', [
          '-y',
          '-ss', '00:00:00',
          '-i', inPath,
          '-t', String(maxDuration),
          '-vf', animFilter,
          '-vcodec', 'libwebp',
          '-lossless', '0',
          '-compression_level', '4',
          '-q:v', String(q),
          '-loop', '0',
          '-preset', 'picture',
          '-an',
          '-vsync', '0',
          outPath
        ], { timeout: 120_000 });

        const st = await fs.stat(outPath);
        if (st.size <= maxWebpBytes || i === presets.length - 1) {
          break;
        }
      }

      const webpWithExif = await addExifToWebp(outPath, STICKER_PACK, STICKER_AUTHOR);

      if (hasAudio) {
        try {
          const encodeOpus = async (bitrate) => {
            await execFileAsync('ffmpeg', [
              '-y',
              '-ss', '00:00:00',
              '-i', inPath,
              '-t', String(maxDuration),
              '-vn',
              '-map', '0:a:0',
              '-c:a', 'libopus',
              '-ar', '48000',
              '-b:a', bitrate,
              '-ac', '1',
              '-f', 'ogg',
              opusPath
            ], { timeout: 90_000 });
            return await fs.readFile(opusPath);
          };

          const opusBitrate = maxDuration > 15 ? '32k' : '48k';
          let opusBuffer = await encodeOpus(opusBitrate);
          if (opusBuffer.length > 950 * 1024) {
            opusBuffer = await encodeOpus('24k');
          }

          let audioSeconds = maxDuration;
          try {
            const { stdout: aDurOut } = await execFileAsync('ffprobe', [
              '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', opusPath
            ], { timeout: 10_000 });
            const aDur = Number((aDurOut || '').trim());
            if (Number.isFinite(aDur) && aDur > 0) {
              audioSeconds = Math.min(60, Math.max(1, Math.round(aDur)));
            }
          } catch {}

          console.log(`[STICKER] crop=${crop} sec=${audioSeconds} hasAudio=true scale=${usedScale} webp=${webpWithExif.length}B opus=${opusBuffer.length}B`);

          if (opusBuffer.length > 0) {
            const fullMsg = await sendSoundStickerMedia({
              sock,
              baileys,
              jid,
              webpBuffer: webpWithExif,
              opusBuffer,
              seconds: audioSeconds,
              quoted: rawMsg,
              width: 320,
              height: 320,
            });
            trackSent(fullMsg);
            return;
          }
        } catch (soundErr) {
          console.error('[SOUND STICKER FALLBACK]', soundErr.message || soundErr);
        }
      } else {
        console.log(`[STICKER] crop=${crop} sec=${maxDuration} hasAudio=false scale=${usedScale} webp=${webpWithExif.length}B`);
      }

      await safeSend(sock, jid, { sticker: webpWithExif }, { quoted: rawMsg });
    }
  } catch (err) {
    console.error('[STICKER ERROR]', err.message || err);
    await safeSend(sock, jid, {
      text: 'Gagal membuat stiker. Pastikan media berupa gambar atau video/GIF (maks 60 detik).'
    }, { quoted: rawMsg });
  } finally {
    await cleanupFiles(inPath, outPath, opusPath);
  }
}

async function handleToMp3(sock, rawMsg, unwrapped, jid) {
  const found = getQuotedOrSelfMedia(rawMsg, unwrapped, ['videoMessage']);
  if (!found) {
    await safeSend(sock, jid, { text: `Reply atau kirim video dengan caption *${botConfig.prefix}tomp3*` }, { quoted: rawMsg });
    return;
  }
  const id = crypto.randomBytes(6).toString('hex');
  const inPath = path.join(TEMP_DIR, `v2a_${id}.mp4`);
  const outPath = path.join(TEMP_DIR, `v2a_${id}.mp3`);
  try {
    const buffer = await downloadMediaWithRetry(sock, found);
    if (!buffer || buffer.length === 0) throw new Error('Gagal mengunduh video.');
    await fs.writeFile(inPath, buffer);
    await execFileAsync('ffmpeg', ['-y', '-i', inPath, '-vn', '-b:a', '128k', outPath], { timeout: 90_000 });
    await safeSend(sock, jid, {
      document: { url: outPath },
      mimetype: 'audio/mpeg',
      fileName: `audio-${id}.mp3`
    }, { quoted: rawMsg });
  } catch (err) {
    console.error('[TOMP3 ERROR]', err.message || err);
    await safeSend(sock, jid, { text: 'Gagal mengubah video ke MP3.' }, { quoted: rawMsg });
  } finally {
    await cleanupFiles(inPath, outPath);
  }
}

async function convertToOpusVn(rawMsg, unwrapped, sock) {
  const found = getQuotedOrSelfMedia(rawMsg, unwrapped, ['audioMessage', 'videoMessage', 'documentMessage']);
  if (!found) return null;
  const id = crypto.randomBytes(6).toString('hex');
  const inPath = path.join(TEMP_DIR, `vn_${id}.input`);
  const outPath = path.join(TEMP_DIR, `vn_${id}.ogg`);
  const buffer = await downloadMediaWithRetry(sock, found);
  if (!buffer || buffer.length === 0) throw new Error('Gagal mengunduh media audio.');
  await fs.writeFile(inPath, buffer);
  await execFileAsync('ffmpeg', ['-y', '-i', inPath, '-vn', '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', outPath], { timeout: 90_000 });
  return { inPath, outPath };
}

async function handleToVn(sock, rawMsg, unwrapped, jid) {
  let files = null;
  try {
    files = await convertToOpusVn(rawMsg, unwrapped, sock);
    if (!files) {
      await safeSend(sock, jid, { text: `Reply audio/MP3/video dengan *${botConfig.prefix}tovn*` }, { quoted: rawMsg });
      return;
    }
    await safeSend(sock, jid, {
      audio: { url: files.outPath },
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true
    }, { quoted: rawMsg }, 'recording');
  } catch (err) {
    console.error('[TOVN ERROR]', err.message || err);
    await safeSend(sock, jid, { text: 'Gagal mengubah audio ke voice note.' }, { quoted: rawMsg });
  } finally {
    if (files) await cleanupFiles(files.inPath, files.outPath);
  }
}

async function handleSendVn(sock, rawMsg, unwrapped, jid, targetArg) {
  const now = Date.now();
  while (sendVnTimestamps.length && now - sendVnTimestamps[0] > 3600_000) {
    sendVnTimestamps.shift();
  }
  if (sendVnTimestamps.length >= MAX_SENDVN_PER_HOUR) {
    await safeSend(sock, jid, { text: `Batas ${MAX_SENDVN_PER_HOUR} sendvn per jam tercapai (anti-ban).` }, { quoted: rawMsg });
    return;
  }
  const num = String(targetArg || '').replace(/\D/g, '');
  if (num.length < 8) {
    await safeSend(sock, jid, { text: `Format: reply audio lalu ketik *${botConfig.prefix}sendvn 62812xxxxxxx*` }, { quoted: rawMsg });
    return;
  }
  let files = null;
  try {
    const check = await sock.onWhatsApp(`${num}@s.whatsapp.net`);
    const targetJid = check?.[0]?.exists ? check[0].jid : null;
    if (!targetJid) {
      await safeSend(sock, jid, { text: `Nomor ${num} tidak terdaftar di WhatsApp.` }, { quoted: rawMsg });
      return;
    }
    files = await convertToOpusVn(rawMsg, unwrapped, sock);
    if (!files) {
      await safeSend(sock, jid, { text: `Reply audio/MP3/video lalu ketik *${botConfig.prefix}sendvn ${num}*` }, { quoted: rawMsg });
      return;
    }
    await safeSend(sock, targetJid, {
      audio: { url: files.outPath },
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true
    }, {}, 'recording');
    sendVnTimestamps.push(Date.now());
    await safeSend(sock, jid, { text: `Voice note berhasil dikirim ke ${num}.` }, { quoted: rawMsg });
  } catch (err) {
    console.error('[SENDVN ERROR]', err.message || err);
    await safeSend(sock, jid, { text: 'Gagal mengirim voice note.' }, { quoted: rawMsg });
  } finally {
    if (files) await cleanupFiles(files.inPath, files.outPath);
  }
}

async function handleYouTube(sock, rawMsg, jid, url, mode) {
  if (!url || !YT_REGEX.test(url)) {
    await safeSend(sock, jid, {
      text: `Masukkan link YouTube yang valid.\nContoh: *${botConfig.prefix}${mode} https://youtu.be/xxxxx*`
    }, { quoted: rawMsg });
    return;
  }
  if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
    await safeSend(sock, jid, { text: 'Antrean download sedang penuh. Coba lagi beberapa detik.' }, { quoted: rawMsg });
    return;
  }

  activeDownloads++;
  const id = crypto.randomBytes(6).toString('hex');
  const outTemplate = path.join(TEMP_DIR, `yt_${id}.%(ext)s`);
  const createdFiles = [];

  try {
    await safeSend(sock, jid, { text: `Memproses ${mode.toUpperCase()}...` }, { quoted: rawMsg });
    const { stdout: metaOut } = await execFileAsync(
      'yt-dlp',
      ['--no-playlist', '--no-warnings', '--print', '%(title)s\n%(duration)s', '--', url],
      { timeout: 30_000 }
    );
    const [rawTitle, rawDuration] = metaOut.trim().split('\n');
    const title = (rawTitle || 'YouTube Media').slice(0, 80);
    const duration = Number(rawDuration) || 0;

    if (duration > 900) {
      await safeSend(sock, jid, { text: 'Durasi maksimal 15 menit.' }, { quoted: rawMsg });
      return;
    }

    const args = mode === 'ytmp3'
      ? [
          '--no-playlist', '--no-warnings',
          '-x', '--audio-format', 'mp3', '--audio-quality', '128K',
          '--max-filesize', `${MAX_MEDIA_MB}M`,
          '-o', outTemplate, '--', url
        ]
      : [
          '--no-playlist', '--no-warnings',
          '-f', 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best[height<=720]/best',
          '--merge-output-format', 'mp4',
          '--max-filesize', `${MAX_MEDIA_MB}M`,
          '-o', outTemplate, '--', url
        ];

    await execFileAsync('yt-dlp', args, { timeout: 180_000 });
    const tmpFiles = await fs.readdir(TEMP_DIR);
    const match = tmpFiles.find((f) => f.startsWith(`yt_${id}.`));
    if (!match) throw new Error('File hasil download tidak ditemukan.');

    const finalPath = path.join(TEMP_DIR, match);
    createdFiles.push(finalPath);
    const stat = await fs.stat(finalPath);
    if (stat.size > MAX_MEDIA_MB * 1024 * 1024) {
      await safeSend(sock, jid, { text: `Ukuran file terlalu besar (maks ${MAX_MEDIA_MB} MB).` }, { quoted: rawMsg });
      return;
    }

    const safeFileName = title.replace(/[\\/:*?"<>|]/g, '').trim() || 'media';
    if (mode === 'ytmp3') {
      await safeSend(sock, jid, {
        document: { url: finalPath },
        mimetype: 'audio/mpeg',
        fileName: `${safeFileName}.mp3`
      }, { quoted: rawMsg });
    } else {
      await safeSend(sock, jid, {
        video: { url: finalPath },
        mimetype: 'video/mp4',
        caption: title
      }, { quoted: rawMsg });
    }
  } catch (err) {
    console.error(`[${mode.toUpperCase()} ERROR]`, err.stderr || err.message || err);
    await safeSend(sock, jid, {
      text: `Gagal download ${mode.toUpperCase()}. Pastikan link publik, bukan live stream, dan di bawah ${MAX_MEDIA_MB} MB.`
    }, { quoted: rawMsg });
  } finally {
    activeDownloads = Math.max(0, activeDownloads - 1);
    const leftover = (await fs.readdir(TEMP_DIR)).filter((f) => f.startsWith(`yt_${id}.`));
    await cleanupFiles(...createdFiles, ...leftover.map((f) => path.join(TEMP_DIR, f)));
  }
}

async function handleSocialDownload(sock, rawMsg, jid, url, platform) {
  const isIg = platform === 'ig';
  const re = isIg ? IG_REGEX : FB_REGEX;
  const label = isIg ? 'Instagram' : 'Facebook';
  if (!url || !re.test(url)) {
    await safeSend(sock, jid, {
      text: `Masukkan link ${label} yang valid.\nContoh: *${botConfig.prefix}${isIg ? 'ig' : 'facebook'} https://...*`
    }, { quoted: rawMsg });
    return;
  }
  if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
    await safeSend(sock, jid, { text: 'Antrean download sedang penuh. Coba lagi beberapa detik.' }, { quoted: rawMsg });
    return;
  }

  activeDownloads++;
  const id = crypto.randomBytes(6).toString('hex');
  const outTemplate = path.join(TEMP_DIR, `soc_${id}.%(ext)s`);
  const createdFiles = [];

  try {
    await safeSend(sock, jid, { text: `Memproses ${label}...` }, { quoted: rawMsg });
    await execFileAsync('yt-dlp', [
      '--no-playlist', '--no-warnings',
      '-f', 'best[ext=mp4]/best',
      '--merge-output-format', 'mp4',
      '--max-filesize', `${MAX_MEDIA_MB}M`,
      '-o', outTemplate, '--', url
    ], { timeout: 180_000 });

    const tmpFiles = await fs.readdir(TEMP_DIR);
    const match = tmpFiles.find((f) => f.startsWith(`soc_${id}.`));
    if (!match) throw new Error('File hasil download tidak ditemukan.');

    const finalPath = path.join(TEMP_DIR, match);
    createdFiles.push(finalPath);
    const stat = await fs.stat(finalPath);
    if (stat.size > MAX_MEDIA_MB * 1024 * 1024) {
      await safeSend(sock, jid, { text: `Ukuran file terlalu besar (maks ${MAX_MEDIA_MB} MB).` }, { quoted: rawMsg });
      return;
    }

    await safeSend(sock, jid, {
      video: { url: finalPath },
      mimetype: 'video/mp4',
      caption: `${label} Downloader`
    }, { quoted: rawMsg });
  } catch (err) {
    console.error(`[${label.toUpperCase()} ERROR]`, err.stderr || err.message || err);
    await safeSend(sock, jid, { text: `Gagal download dari ${label}. Pastikan link publik.` }, { quoted: rawMsg });
  } finally {
    activeDownloads = Math.max(0, activeDownloads - 1);
    const leftover = (await fs.readdir(TEMP_DIR)).filter((f) => f.startsWith(`soc_${id}.`));
    await cleanupFiles(...createdFiles, ...leftover.map((f) => path.join(TEMP_DIR, f)));
  }
}

function normalizeGroupJid(raw) {
  const cleaned = String(raw || '').trim().replace(/^@+/, '');
  if (!cleaned) return '';
  if (cleaned.endsWith('@g.us')) return cleaned;
  if (/^[\d-]+$/.test(cleaned)) return `${cleaned}@g.us`;
  return '';
}

async function handleToImgOrVid(sock, rawMsg, unwrapped, jid, forceVideo = false) {
  const found = getQuotedOrSelfMedia(rawMsg, unwrapped, ['stickerMessage']);
  if (!found) {
    const p = botConfig.prefix;
    await safeSend(sock, jid, {
      text: `Balas stiker (gambar, animasi, atau stiker bersuara) dengan *${p}toimg* atau *${p}tovid*.`
    }, { quoted: rawMsg });
    return;
  }

  try {
    const webpBuffer = await downloadMediaWithRetry(sock, found);
    if (!webpBuffer || webpBuffer.length === 0) {
      throw new Error('Gagal mengunduh stiker.');
    }

    // Try to locate attached sound sticker audio (from quoted message or local cache)
    const ctx = unwrapped.extendedTextMessage?.contextInfo;
    let audioNode =
      extractAudioFromMessage(ctx?.quotedMessage) ||
      extractAudioFromMessage(found.node) ||
      lookupSoundStickerAudio({
        messageId: ctx?.stanzaId,
        jid,
        stickerFileSha256: found.node?.fileSha256
      });

    let opusBuffer = null;
    if (audioNode) {
      const normalized = normalizeAudioMessageMedia(audioNode);
      if (normalized) {
        try {
          const stream = await downloadContentFromMessage(normalized, 'audio');
          const chunks = [];
          for await (const ch of stream) chunks.push(ch);
          const buf = Buffer.concat(chunks);
          if (buf.length > 0) opusBuffer = buf;
        } catch (audioErr) {
          console.warn('[TOIMG AUDIO WARN]', audioErr.message || audioErr);
        }
      }
    }

    const result = await stickerToMedia({
      webpBuffer,
      opusBuffer,
      tempDir: TEMP_DIR,
      execFileAsync,
      forceVideo
    });

    if (result.kind === 'image') {
      await safeSend(sock, jid, {
        image: result.buffer,
        mimetype: result.mimetype,
        caption: 'Berhasil dikonversi dari stiker ke gambar.'
      }, { quoted: rawMsg });
    } else {
      await safeSend(sock, jid, {
        video: result.buffer,
        mimetype: result.mimetype,
        caption: result.hasAudio
          ? 'Berhasil dikonversi dari Sound Sticker ke video + audio.'
          : 'Berhasil dikonversi dari stiker animasi ke video.'
      }, { quoted: rawMsg });
    }
  } catch (err) {
    console.error('[TOIMG/TOVID ERROR]', err.message || err);
    await safeSend(sock, jid, {
      text: 'Gagal mengonversi stiker. Pastikan pesan yang dibalas adalah stiker yang valid.'
    }, { quoted: rawMsg });
  }
}

async function resendViewOnceMedia(sock, targetJid, vo, quotedMsg, captionPrefix = '', sourceRawMsg = null) {
  const found = {
    msg: sourceRawMsg || { key: quotedMsg?.key || { remoteJid: targetJid, fromMe: false }, message: { [vo.type]: vo.node } },
    type: vo.type,
    node: vo.node
  };
  const buffer = await downloadMediaWithRetry(sock, found);
  if (!buffer || !buffer.length) throw new Error('Media view-once kosong.');

  const origCaption = vo.node.caption ? String(vo.node.caption).trim() : '';
  const finalCaption = [captionPrefix, origCaption].filter(Boolean).join('\n');

  if (vo.type === 'imageMessage') {
    await safeSend(sock, targetJid, {
      image: buffer,
      mimetype: vo.node.mimetype || 'image/jpeg',
      ...(finalCaption ? { caption: finalCaption } : {})
    }, quotedMsg ? { quoted: quotedMsg } : {});
  } else if (vo.type === 'videoMessage') {
    await safeSend(sock, targetJid, {
      video: buffer,
      mimetype: vo.node.mimetype || 'video/mp4',
      ...(finalCaption ? { caption: finalCaption } : {})
    }, quotedMsg ? { quoted: quotedMsg } : {});
  } else if (vo.type === 'audioMessage') {
    await safeSend(sock, targetJid, {
      audio: buffer,
      mimetype: vo.node.mimetype || 'audio/ogg; codecs=opus',
      ptt: Boolean(vo.node.ptt)
    }, quotedMsg ? { quoted: quotedMsg } : {});
  }
}

async function processAutoRvo(sock, rawMsg, jid, cachedVo = null) {
  if (!jid.endsWith('@g.us')) return;
  if (!botConfig.autoRvoGroups.includes(jid)) return;

  const vo = cachedVo || extractViewOnceMedia(rawMsg.message);
  if (!vo) return;

  try {
    const senderRaw = rawMsg.key.participantAlt || rawMsg.key.participant || '';
    const senderNum = String(senderRaw).split('@')[0].split(':')[0].replace(/\D/g, '');
    const tag = senderNum ? `[Auto-RVO] dari @${senderNum}` : '[Auto-RVO]';
    console.log(`[AUTO-RVO] Resending ${vo.type} in ${jid}`);
    await resendViewOnceMedia(sock, jid, vo, rawMsg, tag, rawMsg);
  } catch (err) {
    console.error('[AUTO-RVO ERROR]', err.message || err);
  }
}

async function handleRvo(sock, rawMsg, unwrapped, jid, arg, isOwner) {
  const p = botConfig.prefix;
  const tokens = arg ? arg.trim().split(/\s+/) : [];
  const sub = (tokens[0] || '').toLowerCase();

  // .rvo list (Owner only)
  if (sub === 'list') {
    if (!isOwner) return;
    if (!botConfig.autoRvoGroups.length) {
      await safeSend(sock, jid, { text: 'Belum ada grup yang mengaktifkan Auto-RVO.' }, { quoted: rawMsg });
      return;
    }
    const listText = botConfig.autoRvoGroups.map((g, i) => `${i + 1}. ${g}`).join('\n');
    await safeSend(sock, jid, {
      text: `*Daftar Grup Auto-RVO Aktif (${botConfig.autoRvoGroups.length}):*\n${listText}`
    }, { quoted: rawMsg });
    return;
  }

  // .rvo auto [on|off] [@group_id] (Owner only)
  if (sub === 'auto') {
    if (!isOwner) {
      await safeSend(sock, jid, { text: 'Perintah *.rvo auto* hanya untuk Owner.' }, { quoted: rawMsg });
      return;
    }

    let mode = 'toggle';
    let targetGroup = '';

    for (const tok of tokens.slice(1)) {
      const low = tok.toLowerCase();
      if (low === 'on' || low === 'aktif') {
        mode = 'on';
      } else if (low === 'off' || low === 'nonaktif') {
        mode = 'off';
      } else {
        const parsed = normalizeGroupJid(tok);
        if (parsed) targetGroup = parsed;
      }
    }

    if (!targetGroup) {
      if (jid.endsWith('@g.us')) {
        targetGroup = jid;
      } else {
        await safeSend(sock, jid, {
          text:
            `Gunakan *${p}rvo auto* di dalam grup, atau tentukan ID grup:\n` +
            `• *${p}rvo auto @120363xxxxx@g.us*\n` +
            `• *${p}rvo auto off @120363xxxxx@g.us*\n` +
            `Cek ID grup dengan *${p}listgrup*.`
        }, { quoted: rawMsg });
        return;
      }
    }

    const exists = botConfig.autoRvoGroups.includes(targetGroup);
    const enable = mode === 'on' ? true : mode === 'off' ? false : !exists;

    if (enable && !exists) {
      botConfig.autoRvoGroups.push(targetGroup);
    } else if (!enable && exists) {
      botConfig.autoRvoGroups = botConfig.autoRvoGroups.filter((g) => g !== targetGroup);
    }
    await saveConfig();

    await safeSend(sock, jid, {
      text: `Auto-RVO untuk grup *${targetGroup}* sekarang *${enable ? 'AKTIF' : 'NONAKTIF'}*.`
    }, { quoted: rawMsg });
    return;
  }

  // Manual .rvo (reply to view-once message, or direct caption on view-once)
  const ctx = unwrapped.extendedTextMessage?.contextInfo;
  const quotedRaw = ctx?.quotedMessage;
  let vo = extractViewOnceMedia(quotedRaw) || extractViewOnceMedia(rawMsg.message);
  let sourceRawMsg = null;

  // Modern WhatsApp strips url/directPath/mediaKey from quoted View Once stubs; recover from cache!
  if (!hasDownloadableMedia(vo?.node) && ctx?.stanzaId) {
    const cached = viewOnceCache.get(ctx.stanzaId);
    if (cached?.vo) {
      vo = cached.vo;
      sourceRawMsg = cached.rawMsg;
    }
  }

  if (!vo) {
    await safeSend(sock, jid, {
      text: `Balas pesan *View Once* (foto/video/audio) dengan *${p}rvo*.`
    }, { quoted: rawMsg });
    return;
  }

  if (!hasDownloadableMedia(vo.node)) {
    const wasBlocked = Boolean(ctx?.stanzaId && blockedViewOnceIds.has(ctx.stanzaId));
    const reasonText = (wasBlocked || WA_BROWSER_MODE !== 'android')
      ? 'WhatsApp tidak mengirim media View Once ke perangkat tertaut mode Web/Chrome (server WA mengirim stub unavailable). Agar RVO & Auto-RVO berfungsi, sesi bot perlu di-pairing ulang menggunakan mode Android Companion (WA_BROWSER=android).'
      : 'Media View Once ini dikirim sebelum bot aktif atau data medianya sudah dihapus oleh WhatsApp sehingga tidak bisa diunduh lagi.';
    await safeSend(sock, jid, { text: reasonText }, { quoted: rawMsg });
    return;
  }

  try {
    await resendViewOnceMedia(sock, jid, vo, rawMsg, '[RVO]', sourceRawMsg);
  } catch (err) {
    console.error('[RVO ERROR]', err.message || err);
    await safeSend(sock, jid, { text: 'Gagal membuka media View Once.' }, { quoted: rawMsg });
  }
}

async function handleListGrup(sock, rawMsg, jid) {
  try {
    const groupsObj = await sock.groupFetchAllParticipating();
    const groups = Object.values(groupsObj || {});
    if (!groups.length) {
      await safeSend(sock, jid, { text: 'Bot belum bergabung di grup mana pun.' }, { quoted: rawMsg });
      return;
    }

    groups.sort((a, b) => (a.subject || '').localeCompare(b.subject || ''));
    const lines = groups.map((g, i) => {
      const rvoStatus = botConfig.autoRvoGroups.includes(g.id) ? 'ON' : 'OFF';
      const count = Array.isArray(g.participants) ? g.participants.length : 0;
      return `${i + 1}. *${g.subject || 'Tanpa Nama'}* (${count} anggota)\n   ID: \`${g.id}\` | Auto-RVO: *${rvoStatus}*`;
    });

    const p = botConfig.prefix;
    await safeSend(sock, jid, {
      text:
        `*Daftar Grup Bot (${groups.length}):*\n\n` +
        lines.join('\n\n') +
        `\n\nAktifkan Auto-RVO: *${p}rvo auto @<ID_GRUP>*`
    }, { quoted: rawMsg });
  } catch (err) {
    console.error('[LISTGRUP ERROR]', err.message || err);
    await safeSend(sock, jid, { text: 'Gagal mengambil daftar grup.' }, { quoted: rawMsg });
  }
}

async function handleShiroCommand(sock, rawMsg, unwrapped, jid, senderNum, arg, isOwner) {
  const p = botConfig.prefix;
  const isGroup = jid.endsWith('@g.us');

  // In groups: ONLY Owner can invoke .shiro; regular users are silently ignored (no response)
  if (isGroup && !isOwner) {
    return;
  }

  const ctx = unwrapped.extendedTextMessage?.contextInfo;
  const quotedRaw = ctx?.quotedMessage || null;
  const quotedVo = extractViewOnceMedia(quotedRaw);
  const selfVo = extractViewOnceMedia(rawMsg.message);
  const isViewOnce = Boolean(quotedVo || selfVo);

  let foundMedia = getQuotedOrSelfMedia(rawMsg, unwrapped, [
    'imageMessage',
    'videoMessage',
    'documentMessage',
    'audioMessage'
  ]);
  if (foundMedia && !hasDownloadableMedia(foundMedia.node) && ctx?.stanzaId) {
    const cached = viewOnceCache.get(ctx.stanzaId);
    if (cached?.vo) {
      foundMedia = { msg: cached.rawMsg, type: cached.vo.type, node: cached.vo.node };
    }
  }

  const quotedUnwrapped = quotedRaw ? unwrapMessage(quotedRaw) : null;
  const quotedText = quotedUnwrapped ? extractText(quotedUnwrapped) : '';

  if (!arg && !foundMedia && !quotedText) {
    await safeSend(sock, jid, {
      text:
        `*Shiro AI (ShiroHaru-Lyra.2)*\n` +
        `Gunakan: *${p}shiro <pertanyaan>*\n` +
        `• Bisa kirim/reply gambar, video, view-once, VN/musik, dokumen kode/teks, atau pesan.\n` +
        `• Bisa meminta Shiro membuat & mengirim file langsung.\n` +
        `• Reset riwayat: *${p}shiro reset*\n` +
        (isOwner ? `• Kuota Owner: *Unlimited* (bisa dipakai di DM & Grup)` : `• Kuota: 50 percakapan / 12 jam (khusus DM)`)
    }, { quoted: rawMsg });
    return;
  }

  let attachment = null;
  if (foundMedia) {
    try {
      const buf = await downloadMediaWithRetry(sock, foundMedia);
      if (buf && buf.length > 0 && buf.length <= 50 * 1024 * 1024) {
        attachment = {
          type: foundMedia.type,
          buffer: buf,
          fileName: foundMedia.node?.fileName || undefined,
          mimetype: foundMedia.node?.mimetype || undefined,
          isViewOnce,
          isPtt: Boolean(foundMedia.node?.ptt)
        };
      }
    } catch (dlErr) {
      console.warn('[SHIRO AI DL WARN]', dlErr.message || dlErr);
    }
  }

  const result = await handleShiroAI({
    baseDir: __dirname,
    tempDir: TEMP_DIR,
    execFileAsync,
    userPhone: senderNum || jid.split('@')[0],
    jid,
    promptText: arg,
    quotedText,
    attachment,
    isOwner,
    isGroup
  });

  if (result.suppress) return;

  if (result.text) {
    await safeSend(sock, jid, { text: result.text }, { quoted: rawMsg });
  }

  for (const f of result.files || []) {
    try {
      await safeSend(sock, jid, {
        document: { url: f.filePath },
        mimetype: f.mimetype,
        fileName: f.fileName
      }, { quoted: rawMsg });
      if (f.cleanupAfterSend) {
        await cleanupFiles(f.filePath);
      }
    } catch (sendFileErr) {
      console.error('[SHIRO AI SEND FILE ERROR]', sendFileErr.message || sendFileErr);
    }
  }
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion();
  const browserTuple = WA_BROWSER_MODE === 'android'
    ? Browsers.android('13')
    : Browsers.ubuntu('Chrome');
  console.log(`[BOT] Starting Baileys WA version ${version.join('.')} | Phone: ${PHONE_NUMBER} | Prefix: [${botConfig.prefix}] | Browser: ${browserTuple.join(' ')}`);

  const sock = makeWASocket({
    version,
    logger,
    browser: browserTuple,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });

  sock.ev.on('creds.update', saveCreds);

  let pairingRequested = false;

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr && !state.creds.registered && !pairingRequested) {
      pairingRequested = true;
      try {
        const rawCode = await sock.requestPairingCode(PHONE_NUMBER);
        const formatted = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode;
        console.log(`PAIRING CODE (${PHONE_NUMBER}): ${formatted}`);
      } catch (err) {
        pairingRequested = false;
        console.error('[PAIRING ERROR]', err?.message || err);
      }
    }
    if (connection === 'open') {
      activeSock = sock;
      console.log(`[BOT] CONNECTED! Session tersimpan di ${SESSION_DIR}`);
      if (!schedulerInitialized) {
        schedulerInitialized = true;
        const notifyUser = async (targetJid, msgText) => {
          if (!activeSock || !targetJid) return;
          await safeSend(activeSock, targetJid, { text: msgText });
        };
        startScheduler(notifyUser);
        recoverOnBoot(notifyUser)
          .then((r) => console.log(`[SCHEDULER] Boot recovery done: recovered=${r.recovered}, cleaned=${r.cleaned}`))
          .catch((e) => console.error('[SCHEDULER BOOT ERROR]', e?.message || e));
      }
    }
    if (connection === 'close') {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`[BOT] Connection closed (code=${statusCode}). Reconnect=${shouldReconnect}`);
      if (shouldReconnect) setTimeout(() => startBot(), 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;

    for (const rawMsg of messages) {
      const startTime = Date.now();
      try {
        // Detect WhatsApp server-side View Once block (<unavailable type="view_once">)
        if (rawMsg.key?.isViewOnce && !rawMsg.message) {
          markBlockedViewOnce(rawMsg.key.id);
          console.log(`[RVO-BLOCKED] View Once stub (unavailable) id=${rawMsg.key.id} jid=${rawMsg.key.remoteJid} mode=${WA_BROWSER_MODE}`);
          continue;
        }
        if (!rawMsg.message) continue;

        // For 'append' syncs, only cache recent View Once messages (last 2 minutes), never run commands
        if (type === 'append') {
          const tsSec = Number(rawMsg.messageTimestamp || 0);
          if (tsSec > 0 && (Date.now() / 1000 - tsSec) <= 120) {
            cacheIncomingViewOnce(rawMsg);
          }
          continue;
        }
        const jid = rawMsg.key.remoteJid;
        if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue;
        if (rawMsg.key.id && sentMessageIds.has(rawMsg.key.id)) continue;

        // Cache incoming Sound Sticker audio metadata for .toimg/.tovid
        try {
          const audioFound = extractAudioFromMessage(rawMsg.message);
          if (audioFound) {
            const stickerNode = rawMsg.message?.stickerMessage || rawMsg.message?.audioStickerMessage?.message?.stickerMessage;
            cacheSoundStickerAudio({
              messageId: rawMsg.key.id,
              jid,
              stickerFileSha256: stickerNode?.fileSha256,
              audioMessage: audioFound
            });
          }
        } catch {}

        // Cache incoming View Once messages (for manual .rvo & .shiro) and run Auto-RVO for enabled groups
        const incomingVo = cacheIncomingViewOnce(rawMsg);
        await processAutoRvo(sock, rawMsg, jid, incomingVo);

        const unwrapped = unwrapMessage(rawMsg.message);
        const text = extractText(unwrapped);
        const p = botConfig.prefix;
        if (!text.startsWith(p)) continue;

        const parts = text.slice(p.length).trim().split(/\s+/);
        const cmd = (parts.shift() || '').toLowerCase();
        const arg = parts.join(' ').trim();

        const validCmds = [
          'menu', 'help', 'ping',
          's', 'sticker', 'stiker', 's.crop', 'scrop',
          'toimg', 'toimage', 'tovid', 'tovideo', 'tomp4',
          'rvo', 'listgrup', 'listgroup', 'listgc',
          'shiro',
          'tomp3', 'tovn', 'sendvn',
          'ytmp3', 'ytmp4', 'ig', 'igdl', 'facebook', 'fb',
          'owner', 'self', 'public', 'setprefix'
        ];
        if (!validCmds.includes(cmd)) continue;

        const sender = rawMsg.key.participant || jid;
        const senderAlt = rawMsg.key.participantAlt || rawMsg.key.remoteJidAlt || '';
        const toNum = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');
        const senderNum = toNum(sender);
        const senderAltNum = toNum(senderAlt);
        const isOwner = Boolean(rawMsg.key.fromMe) || OWNER_NUMBERS.has(senderNum) || OWNER_NUMBERS.has(senderAltNum);

        if (botConfig.selfMode && !isOwner) continue;

        const now = Date.now();
        const lastUse = cooldownMap.get(sender) || 0;
        if (!isOwner && now - lastUse < COOLDOWN_MS) continue;
        cooldownMap.set(sender, now);

        const msgTsMs = Number(rawMsg.messageTimestamp || 0) * 1000;
        const speedMs = msgTsMs > 0 && now >= msgTsMs && (now - msgTsMs) < 60_000
          ? (now - msgTsMs)
          : Math.max(1, Date.now() - startTime);

        if (cmd === 'menu' || cmd === 'help') {
          await safeSend(sock, jid, {
            text:
              `╭─ ShiroBot WA ─\n` +
              `│ Prefix      : [${p}]\n` +
              `│ Mode        : ${botConfig.selfMode ? 'SELF' : 'PUBLIC'}\n` +
              `│ Runtime VPS : ${formatRuntime(os.uptime())}\n` +
              `│ Runtime Bot : ${formatRuntime(process.uptime())}\n` +
              `│ Speed       : ${speedMs} ms\n` +
              `╰──────────────\n\n` +
              `*Sticker & Media*\n` +
              `• *${p}s* / *${p}sticker* — Stiker rasio asli (1–60 detik + audio)\n` +
              `• *${p}s.crop* / *${p}scrop* — Stiker crop 1:1 (1–60 detik + audio)\n` +
              `• *${p}toimg* / *${p}tovid* — Stiker ke Gambar / Video + Audio\n` +
              `• *${p}rvo* — Buka pesan View Once\n` +
              `• *${p}tomp3* — Video ke MP3 (Dokumen)\n` +
              `• *${p}tovn* — Audio/MP3 ke Voice Note\n\n` +
              `*Shiro AI (Khusus DM)*\n` +
              `• *${p}shiro <pesan>* — AI Agent (Web Builder, Deploy Tunnel 5j, Zip/Unzip, Media)\n` +
              `• *${p}shiro reset* — Reset riwayat percakapan AI\n\n` +
              `*Downloader*\n` +
              `• *${p}ytmp3 <link>* — YouTube MP3 (Dokumen)\n` +
              `• *${p}ytmp4 <link>* — YouTube Video HD\n` +
              `• *${p}ig* / *${p}igdl <link>* — Download Instagram\n` +
              `• *${p}facebook <link>* — Download Facebook\n\n` +
              `*Lainnya*\n` +
              `• *${p}ping* — Cek speed bot\n` +
              `• *${p}owner* — Kontak Owner` +
              (isOwner
                ? `\n\n*Owner Only*\n` +
                  `• *${p}listgrup* — Daftar grup & ID grup\n` +
                  `• *${p}rvo auto* — Toggle Auto-RVO grup ini\n` +
                  `• *${p}rvo auto @<id_grup>* — Toggle Auto-RVO grup target\n` +
                  `• *${p}rvo list* — Daftar grup Auto-RVO aktif\n` +
                  `• *${p}self* / *${p}public* — Ganti mode bot\n` +
                  `• *${p}setprefix <simbol>* — Ganti prefix\n` +
                  `• *${p}sendvn <no>* — Kirim audio sebagai VN (maks 5/jam)`
                : '')
          }, { quoted: rawMsg });
        } else if (cmd === 'ping') {
          await safeSend(sock, jid, { text: `Pong! Speed: *${speedMs} ms*` }, { quoted: rawMsg });
        } else if (cmd === 's' || cmd === 'sticker' || cmd === 'stiker') {
          await handleSticker(sock, rawMsg, unwrapped, jid, false);
        } else if (cmd === 's.crop' || cmd === 'scrop') {
          await handleSticker(sock, rawMsg, unwrapped, jid, true);
        } else if (cmd === 'toimg' || cmd === 'toimage') {
          await handleToImgOrVid(sock, rawMsg, unwrapped, jid, false);
        } else if (cmd === 'tovid' || cmd === 'tovideo' || cmd === 'tomp4') {
          await handleToImgOrVid(sock, rawMsg, unwrapped, jid, true);
        } else if (cmd === 'rvo') {
          await handleRvo(sock, rawMsg, unwrapped, jid, arg, isOwner);
        } else if (cmd === 'listgrup' || cmd === 'listgroup' || cmd === 'listgc') {
          if (!isOwner) continue;
          await handleListGrup(sock, rawMsg, jid);
        } else if (cmd === 'shiro') {
          await handleShiroCommand(sock, rawMsg, unwrapped, jid, senderNum || senderAltNum, arg, isOwner);
        } else if (cmd === 'tomp3') {
          await handleToMp3(sock, rawMsg, unwrapped, jid);
        } else if (cmd === 'tovn') {
          await handleToVn(sock, rawMsg, unwrapped, jid);
        } else if (cmd === 'sendvn') {
          if (!isOwner) continue;
          await handleSendVn(sock, rawMsg, unwrapped, jid, arg);
        } else if (cmd === 'ytmp3' || cmd === 'ytmp4') {
          await handleYouTube(sock, rawMsg, jid, arg, cmd);
        } else if (cmd === 'ig' || cmd === 'igdl') {
          await handleSocialDownload(sock, rawMsg, jid, arg, 'ig');
        } else if (cmd === 'facebook' || cmd === 'fb') {
          await handleSocialDownload(sock, rawMsg, jid, arg, 'fb');
        } else if (cmd === 'owner') {
          await safeSend(sock, jid, { text: 'Owner ShiroBot: https://wa.me/6282112439625' }, { quoted: rawMsg });
        } else if (cmd === 'self') {
          if (!isOwner) continue;
          botConfig.selfMode = true;
          await saveConfig();
          await safeSend(sock, jid, { text: 'Bot sekarang dalam mode *SELF* (khusus owner).' }, { quoted: rawMsg });
        } else if (cmd === 'public') {
          if (!isOwner) continue;
          botConfig.selfMode = false;
          await saveConfig();
          await safeSend(sock, jid, { text: 'Bot sekarang dalam mode *PUBLIC* (semua user).' }, { quoted: rawMsg });
        } else if (cmd === 'setprefix') {
          if (!isOwner) continue;
          if (!arg || !ALLOWED_PREFIXES.includes(arg)) {
            await safeSend(sock, jid, {
              text: `Pilih 1 simbol prefix: ${ALLOWED_PREFIXES.join(' ')}\nContoh: *${p}setprefix .*`
            }, { quoted: rawMsg });
            continue;
          }
          botConfig.prefix = arg;
          await saveConfig();
          await safeSend(sock, jid, { text: `Prefix berhasil diubah menjadi *[${arg}]*. Cek *${arg}menu*` }, { quoted: rawMsg });
        }
      } catch (err) {
        console.error('[MSG HANDLER ERROR]', err?.message || err);
      }
    }
  });
}

startBot().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
