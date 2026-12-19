const fs = require('fs');
const path = require('path');

/**
 * Sound Sticker (StickerMessage.audioMessage & Message.audioStickerMessage)
 * Runtime Protobuf Extension & Media Sender for @whiskeysockets/baileys
 *
 * Referensi wire protocol WhatsApp:
 * - StickerMessage field 26: optional AudioMessage audioMessage (oneof audio)
 * - Message field 134: optional FutureProofMessage audioStickerMessage
 */

const SOUND_STICKER_CACHE_FILE = path.join(__dirname, '..', 'sound_sticker_cache.json');
const SOUND_STICKER_CACHE_MAX = 300;
const soundStickerMemCache = new Map();
let soundStickerDiskLoaded = false;

function toBase64IfBytes(val) {
    if (!val) return null;
    if (typeof val === 'string') return val;
    if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
        return Buffer.from(val).toString('base64');
    }
    if (val && val.type === 'Buffer' && Array.isArray(val.data)) {
        return Buffer.from(val.data).toString('base64');
    }
    if (typeof val === 'object' && typeof val[0] === 'number') {
        const len = Object.keys(val).filter((k) => /^\d+$/.test(k)).length;
        if (len > 0) {
            const arr = new Uint8Array(len);
            for (let i = 0; i < len; i++) arr[i] = val[i];
            return Buffer.from(arr).toString('base64');
        }
    }
    return null;
}

function toBufferIfEncoded(val) {
    if (!val) return undefined;
    if (Buffer.isBuffer(val)) return val;
    if (val instanceof Uint8Array) return Buffer.from(val);
    if (typeof val === 'string') return Buffer.from(val, 'base64');
    if (val && val.type === 'Buffer' && Array.isArray(val.data)) return Buffer.from(val.data);
    if (typeof val === 'object' && typeof val[0] === 'number') {
        const len = Object.keys(val).filter((k) => /^\d+$/.test(k)).length;
        if (len > 0) {
            const buf = Buffer.allocUnsafe(len);
            for (let i = 0; i < len; i++) buf[i] = val[i];
            return buf;
        }
    }
    return undefined;
}

function serializeAudioMeta(audioMsg) {
    if (!audioMsg || typeof audioMsg !== 'object') return null;
    if (!(audioMsg.mediaKey || audioMsg.url || audioMsg.directPath)) return null;
    return {
        url: audioMsg.url || null,
        directPath: audioMsg.directPath || null,
        mediaKey: toBase64IfBytes(audioMsg.mediaKey),
        fileSha256: toBase64IfBytes(audioMsg.fileSha256),
        fileEncSha256: toBase64IfBytes(audioMsg.fileEncSha256),
        mimetype: audioMsg.mimetype || 'audio/ogg; codecs=opus',
        seconds: audioMsg.seconds || 1,
        ptt: Boolean(audioMsg.ptt),
        fileLength: audioMsg.fileLength ? Number(audioMsg.fileLength) : undefined
    };
}

function normalizeAudioMessageMedia(audioMsg) {
    if (!audioMsg || typeof audioMsg !== 'object') return null;
    const mediaKey = toBufferIfEncoded(audioMsg.mediaKey);
    const url = audioMsg.url || undefined;
    const directPath = audioMsg.directPath || undefined;
    if (!mediaKey && !url && !directPath) return null;
    return {
        ...audioMsg,
        mediaKey,
        fileSha256: toBufferIfEncoded(audioMsg.fileSha256) || audioMsg.fileSha256,
        fileEncSha256: toBufferIfEncoded(audioMsg.fileEncSha256) || audioMsg.fileEncSha256,
        url,
        directPath
    };
}

function ensureSoundStickerDiskLoaded() {
    if (soundStickerDiskLoaded) return;
    soundStickerDiskLoaded = true;
    try {
        if (!fs.existsSync(SOUND_STICKER_CACHE_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(SOUND_STICKER_CACHE_FILE, 'utf8'));
        if (Array.isArray(raw)) {
            for (const entry of raw) {
                if (entry && entry.key && entry.audio) {
                    soundStickerMemCache.set(entry.key, entry.audio);
                }
            }
        }
    } catch (_) {}
}

function persistSoundStickerDisk() {
    try {
        const dir = path.dirname(SOUND_STICKER_CACHE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const entries = Array.from(soundStickerMemCache.entries()).slice(-SOUND_STICKER_CACHE_MAX);
        fs.writeFileSync(
            SOUND_STICKER_CACHE_FILE,
            JSON.stringify(entries.map(([key, audio]) => ({ key, audio }))),
            'utf8'
        );
    } catch (_) {}
}

/**
 * Cari AudioMessage yang menempel pada Sound Sticker dari berbagai kemungkinan struktur wrapper/nested.
 */
function extractAudioFromMessage(obj, depth = 0, seen = new Set()) {
    if (!obj || typeof obj !== 'object' || depth > 14 || seen.has(obj)) return null;
    seen.add(obj);

    const direct = obj.audioMessage;
    if (direct && typeof direct === 'object' && (direct.mediaKey || direct.url || direct.directPath)) {
        return direct;
    }

    const stickerInner = obj.stickerMessage?.audioMessage;
    if (stickerInner && typeof stickerInner === 'object' && (stickerInner.mediaKey || stickerInner.url || stickerInner.directPath)) {
        return stickerInner;
    }

    const priorityKeys = [
        'msg',
        'message',
        'rawMessage',
        'fakeObj',
        'stickerMessage',
        'audioStickerMessage',
        'deviceSentMessage',
        'ephemeralMessage',
        'viewOnceMessage',
        'viewOnceMessageV2',
        'viewOnceMessageV2Extension',
        'documentWithCaptionMessage',
        'editedMessage',
        'associatedChildMessage',
        'groupStatusMessage',
        'groupStatusMessageV2',
        'botInvokeMessage',
        'quotedMessage',
        'contextInfo'
    ];
    for (const k of priorityKeys) {
        if (obj[k] && typeof obj[k] === 'object') {
            const found = extractAudioFromMessage(obj[k], depth + 1, seen);
            if (found) return found;
        }
    }
    return null;
}

/**
 * Simpan metadata AudioMessage dari Sound Sticker berdasarkan message ID & fileSha256 sticker.
 */
function cacheSoundStickerAudio({ messageId, jid, stickerFileSha256, audioMessage }) {
    const meta = serializeAudioMeta(audioMessage);
    if (!meta) return false;
    ensureSoundStickerDiskLoaded();

    const keys = [];
    if (messageId) {
        keys.push(`id:${messageId}`);
        if (jid) keys.push(`jid:${jid}:${messageId}`);
    }
    const shaB64 = toBase64IfBytes(stickerFileSha256);
    if (shaB64) {
        keys.push(`sha:${shaB64}`);
    }
    if (!keys.length) return false;

    for (const k of keys) {
        soundStickerMemCache.delete(k);
        soundStickerMemCache.set(k, meta);
    }
    while (soundStickerMemCache.size > SOUND_STICKER_CACHE_MAX * 2) {
        const oldest = soundStickerMemCache.keys().next().value;
        soundStickerMemCache.delete(oldest);
    }
    persistSoundStickerDisk();
    return true;
}

function lookupSoundStickerAudio({ messageId, jid, stickerFileSha256 }) {
    ensureSoundStickerDiskLoaded();
    const candidates = [];
    if (jid && messageId) candidates.push(`jid:${jid}:${messageId}`);
    if (messageId) candidates.push(`id:${messageId}`);
    const shaB64 = toBase64IfBytes(stickerFileSha256);
    if (shaB64) candidates.push(`sha:${shaB64}`);

    for (const k of candidates) {
        const hit = soundStickerMemCache.get(k);
        if (hit) return normalizeAudioMessageMedia(hit);
    }
    return null;
}

function readVarint(buf, pos, end) {
    let value = 0;
    let shift = 0;
    while (pos < end) {
        const b = buf[pos++];
        if (shift < 28) {
            value |= (b & 0x7f) << shift;
        }
        if ((b & 0x80) === 0) {
            return { value: value >>> 0, pos };
        }
        shift += 7;
        if (shift > 70) {
            break;
        }
    }
    return null;
}

function scanProtobufField(buf, startPos, endPos, targetFieldNo) {
    let pos = startPos;
    while (pos < endPos) {
        const tagRes = readVarint(buf, pos, endPos);
        if (!tagRes) break;
        const tag = tagRes.value;
        pos = tagRes.pos;
        const fieldNo = tag >>> 3;
        const wireType = tag & 7;

        if (wireType === 0) {
            const vRes = readVarint(buf, pos, endPos);
            if (!vRes) break;
            pos = vRes.pos;
        } else if (wireType === 1) {
            pos += 8;
        } else if (wireType === 2) {
            const lenRes = readVarint(buf, pos, endPos);
            if (!lenRes) break;
            const len = lenRes.value;
            pos = lenRes.pos;
            if (pos + len > endPos) break;
            if (fieldNo === targetFieldNo) {
                return buf.subarray(pos, pos + len);
            }
            pos += len;
        } else if (wireType === 5) {
            pos += 4;
        } else {
            break;
        }
    }
    return null;
}

function scanLengthDelimitedFields(buf, startPos, endPos, minFieldNo = 24) {
    const out = [];
    let pos = startPos;
    while (pos < endPos) {
        const tagRes = readVarint(buf, pos, endPos);
        if (!tagRes) break;
        const tag = tagRes.value;
        pos = tagRes.pos;
        const fieldNo = tag >>> 3;
        const wireType = tag & 7;

        if (wireType === 0) {
            const vRes = readVarint(buf, pos, endPos);
            if (!vRes) break;
            pos = vRes.pos;
        } else if (wireType === 1) {
            pos += 8;
        } else if (wireType === 2) {
            const lenRes = readVarint(buf, pos, endPos);
            if (!lenRes) break;
            const len = lenRes.value;
            pos = lenRes.pos;
            if (pos + len > endPos) break;
            if (fieldNo >= minFieldNo) {
                out.push({ fieldNo, slice: buf.subarray(pos, pos + len) });
            }
            pos += len;
        } else if (wireType === 5) {
            pos += 4;
        } else {
            break;
        }
    }
    return out;
}

function unwrapMessageContainers(msg) {
    let cur = msg;
    for (let i = 0; i < 6 && cur && typeof cur === 'object'; i++) {
        if (cur.ephemeralMessage?.message) {
            cur = cur.ephemeralMessage.message;
        } else if (cur.deviceSentMessage?.message) {
            cur = cur.deviceSentMessage.message;
        } else if (cur.viewOnceMessage?.message) {
            cur = cur.viewOnceMessage.message;
        } else if (cur.viewOnceMessageV2?.message) {
            cur = cur.viewOnceMessageV2.message;
        } else if (cur.viewOnceMessageV2Extension?.message) {
            cur = cur.viewOnceMessageV2Extension.message;
        } else if (cur.documentWithCaptionMessage?.message) {
            cur = cur.documentWithCaptionMessage.message;
        } else if (cur.associatedChildMessage?.message) {
            cur = cur.associatedChildMessage.message;
        } else if (cur.audioStickerMessage?.message) {
            const siblingAudio = cur.audioStickerMessage.message.audioMessage;
            cur = cur.audioStickerMessage.message;
            if (siblingAudio && cur?.stickerMessage && !cur.stickerMessage.audioMessage) {
                cur.stickerMessage.audioMessage = siblingAudio;
            }
        } else {
            break;
        }
    }
    return cur;
}

function getDecodeBounds(readerOrBuf, length) {
    if (!readerOrBuf) return null;
    if (readerOrBuf instanceof Uint8Array) {
        const end = length === undefined ? readerOrBuf.length : Math.min(readerOrBuf.length, length);
        return { buf: readerOrBuf, start: 0, end };
    }
    if (readerOrBuf.buf instanceof Uint8Array && typeof readerOrBuf.pos === 'number') {
        const start = readerOrBuf.pos;
        const maxLen = typeof readerOrBuf.len === 'number' ? readerOrBuf.len : readerOrBuf.buf.length;
        const end = length === undefined ? maxLen : Math.min(maxLen, start + length);
        return { buf: readerOrBuf.buf, start, end };
    }
    return null;
}

function patchSubmessageField(ParentCls, ChildCls, fieldName, fieldNo, extraDecodeFallback = null) {
    const marker = `__soundStickerPatched_${fieldName}`;
    if (!ParentCls || !ChildCls || ParentCls[marker]) return false;
    // Skip monkey-patching when Baileys WAProto already defines this field natively (e.g. Baileys 7.2+)
    // to prevent double-encoding field 26/134 on the wire which causes "Couldn't play sticker sound".
    if (Object.prototype.hasOwnProperty.call(ParentCls.prototype, fieldName)) {
        ParentCls[marker] = true;
        return true;
    }

    const wireTag = (fieldNo << 3) | 2;
    const oneOfKey = `_${fieldName}`;

    if (!Object.prototype.hasOwnProperty.call(ParentCls.prototype, fieldName)) {
        ParentCls.prototype[fieldName] = null;
    }
    if (!Object.getOwnPropertyDescriptor(ParentCls.prototype, oneOfKey)) {
        Object.defineProperty(ParentCls.prototype, oneOfKey, {
            configurable: true,
            get() {
                return this[fieldName] != null ? fieldName : undefined;
            },
            set(v) {
                if (v !== fieldName) {
                    this[fieldName] = null;
                }
            }
        });
    }

    const origEncode = ParentCls.encode;
    const origDecode = ParentCls.decode;
    const origFromObject = ParentCls.fromObject;
    const origToObject = ParentCls.toObject;

    ParentCls.encode = function encode(m, w) {
        const writer = origEncode.call(this, m, w);
        if (m && m[fieldName] != null && Object.prototype.hasOwnProperty.call(m, fieldName)) {
            ChildCls.encode(m[fieldName], writer.uint32(wireTag).fork()).ldelim();
        }
        return writer;
    };

    ParentCls.decode = function decode(r, l, e) {
        const bounds = getDecodeBounds(r, l);
        const rawSlice = bounds ? scanProtobufField(bounds.buf, bounds.start, bounds.end, fieldNo) : null;
        const unknownFields = (!rawSlice && bounds && typeof extraDecodeFallback === 'function')
            ? scanLengthDelimitedFields(bounds.buf, bounds.start, bounds.end, 24)
            : null;
        const res = origDecode.call(this, r, l, e);
        if (rawSlice && res) {
            try {
                const decodedChild = ChildCls.decode(rawSlice);
                if (decodedChild && (typeof extraDecodeFallback !== 'function' || Object.keys(decodedChild).length > 0)) {
                    res[fieldName] = decodedChild;
                }
            } catch (_) {}
        }
        if (res && !res[fieldName] && typeof extraDecodeFallback === 'function') {
            try {
                extraDecodeFallback({ res, rawSlice, unknownFields, bounds });
            } catch (_) {}
        }
        return res;
    };

    ParentCls.fromObject = function fromObject(d) {
        const res = origFromObject.call(this, d);
        if (d && d[fieldName] != null) {
            if (typeof d[fieldName] !== 'object') {
                throw new TypeError(`${fieldName}: object expected`);
            }
            res[fieldName] = ChildCls.fromObject(d[fieldName]);
        }
        return res;
    };

    ParentCls.toObject = function toObject(m, o) {
        const d = origToObject.call(this, m, o);
        if (m && m[fieldName] != null && Object.prototype.hasOwnProperty.call(m, fieldName)) {
            d[fieldName] = ChildCls.toObject(m[fieldName], o);
            if (o && o.oneofs) {
                d[oneOfKey] = fieldName;
            }
        }
        return d;
    };

    ParentCls[marker] = true;
    return true;
}

/**
 * Daftarkan field Sound Sticker (StickerMessage.audioMessage = 26 & Message.audioStickerMessage = 134)
 * ke runtime WAProto milik @whiskeysockets/baileys secara idempoten.
 */
function patchBaileysSoundStickerProto(baileysModule) {
    const protoRoot = baileysModule?.WAProto || baileysModule?.proto;
    const Message = protoRoot?.Message;
    const StickerMessage = Message?.StickerMessage;
    const AudioMessage = Message?.AudioMessage;
    const FutureProofMessage = Message?.FutureProofMessage;

    if (!Message || !StickerMessage || !AudioMessage) {
        return { patched: false, reason: 'WAProto Message/StickerMessage/AudioMessage tidak tersedia' };
    }

    const isValidAudioObj = (aud) => {
        if (!aud || typeof aud !== 'object') return false;
        const hasKey = Boolean(aud.mediaKey && (aud.mediaKey.length >= 16 || typeof aud.mediaKey === 'string'));
        const hasPath = Boolean(aud.url || aud.directPath);
        return Boolean((hasKey && hasPath) || (/audio/i.test(aud.mimetype || '') && (hasKey || hasPath)));
    };

    const stickerPatched = patchSubmessageField(
        StickerMessage,
        AudioMessage,
        'audioMessage',
        26,
        ({ res, unknownFields }) => {
            if (!Array.isArray(unknownFields) || !unknownFields.length) return;
            for (const { fieldNo, slice } of unknownFields) {
                try {
                    const cand = AudioMessage.decode(slice);
                    if (isValidAudioObj(cand)) {
                        res.audioMessage = cand;
                        res._soundStickerFieldNo = fieldNo;
                        return;
                    }
                } catch (_) {}
                if (FutureProofMessage) {
                    try {
                        const fp = FutureProofMessage.decode(slice);
                        const nested = extractAudioFromMessage(fp);
                        if (isValidAudioObj(nested)) {
                            res.audioMessage = nested;
                            res._soundStickerFieldNo = fieldNo;
                            return;
                        }
                    } catch (_) {}
                }
            }
        }
    );

    const msgPatched = FutureProofMessage
        ? patchSubmessageField(
            Message,
            FutureProofMessage,
            'audioStickerMessage',
            134,
            ({ res, rawSlice }) => {
                if (!rawSlice) return;
                if (!res.audioStickerMessage || !res.audioStickerMessage.message) {
                    try {
                        const directMsg = Message.decode(rawSlice);
                        if (directMsg && (directMsg.stickerMessage || directMsg.audioMessage)) {
                            res.audioStickerMessage = FutureProofMessage.create({ message: directMsg });
                            return;
                        }
                    } catch (_) {}
                    try {
                        const directSticker = StickerMessage.decode(rawSlice);
                        if (directSticker && (directSticker.url || directSticker.directPath || directSticker.mediaKey)) {
                            res.audioStickerMessage = FutureProofMessage.create({
                                message: Message.create({ stickerMessage: directSticker })
                            });
                        }
                    } catch (_) {}
                }
            }
        )
        : false;

    return {
        patched: Boolean(stickerPatched || msgPatched || StickerMessage.__soundStickerPatched_audioMessage),
        stickerAudioField26: Boolean(StickerMessage.__soundStickerPatched_audioMessage),
        messageAudioStickerField134: Boolean(Message.__soundStickerPatched_audioStickerMessage)
    };
}

/**
 * Upload WebP animasi (sticker) dan OGG Opus (audio), lalu gabungkan ke StickerMessage.audioMessage (field 26)
 * dan kirim lewat sock.relayMessage().
 */
async function sendSoundStickerMedia({
    sock,
    baileys,
    jid,
    webpBuffer,
    opusBuffer,
    seconds = 1,
    quoted = undefined,
    width = 320,
    height = 320,
    mimetype = 'image/webp',
    options = {}
}) {
    if (!sock || typeof sock.waUploadToServer !== 'function' || typeof sock.relayMessage !== 'function') {
        throw new Error('Socket Baileys tidak valid atau belum memiliki waUploadToServer/relayMessage');
    }
    if (!Buffer.isBuffer(webpBuffer) || !webpBuffer.length) {
        throw new Error('Buffer WebP sticker kosong');
    }
    if (!Buffer.isBuffer(opusBuffer) || !opusBuffer.length) {
        throw new Error('Buffer OGG Opus audio kosong');
    }

    patchBaileysSoundStickerProto(baileys);

    const { prepareWAMessageMedia, generateWAMessageFromContent } = baileys;
    const userJid = sock?.authState?.creds?.me?.id || sock?.user?.id;
    const mediaOpts = {
        upload: sock.waUploadToServer,
        userJid,
        logger: sock.logger,
        jid
    };

    const [{ stickerMessage }, { audioMessage }] = await Promise.all([
        prepareWAMessageMedia({
            sticker: webpBuffer,
            mimetype,
            isAnimated: true,
            width,
            height
        }, mediaOpts),
        prepareWAMessageMedia({
            audio: opusBuffer,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: false,
            seconds: Math.max(1, Math.round(Number(seconds) || 1))
        }, mediaOpts)
    ]);

    stickerMessage.isAnimated = true;
    stickerMessage.stickerSentTs = Date.now();
    stickerMessage.audioMessage = audioMessage;

    const payload = options?.wrapAudioSticker
        ? { audioStickerMessage: { message: { stickerMessage } } }
        : { stickerMessage };

    const fullMsg = generateWAMessageFromContent(jid, payload, {
        quoted,
        userJid,
        ephemeralExpiration: options?.ephemeralExpiration
    });

    await sock.relayMessage(jid, fullMsg.message, {
        messageId: fullMsg.key.id,
        useCachedGroupMetadata: options?.useCachedGroupMetadata,
        statusJidList: options?.statusJidList
    });

    cacheSoundStickerAudio({
        messageId: fullMsg?.key?.id,
        jid,
        stickerFileSha256: stickerMessage?.fileSha256,
        audioMessage
    });

    return fullMsg;
}

module.exports = {
    scanProtobufField,
    scanLengthDelimitedFields,
    unwrapMessageContainers,
    patchBaileysSoundStickerProto,
    sendSoundStickerMedia,
    extractAudioFromMessage,
    normalizeAudioMessageMedia,
    cacheSoundStickerAudio,
    lookupSoundStickerAudio
};
