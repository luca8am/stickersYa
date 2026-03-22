import { default as makeWASocket, useMultiFileAuthState, DisconnectReason, downloadContentFromMessage, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { exec } from 'child_process';
import ytDlp from 'yt-dlp-exec';
import ffmpegPath from 'ffmpeg-static';
import { instagramGetUrl } from 'instagram-url-direct';
import express from 'express';
import cors from 'cors';
import ngrok from '@ngrok/ngrok';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

import { getOrCreateUser, getCachedUrl, saveStickerData, makeStickerPublic, bulkMakePublic, updateNickname, getPublicStickers, getStickerById, logReport, getLastSticker } from './services/supabase.js';
import { addStickerMetadata } from './utils/exif.js';

// --- Configuración ---
const PORT = process.env.PORT || 3000;
const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const FFMPEG_FILTER_CROP = 'fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse';

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

// API para Health Check / Keep-alive
app.get('/ping', (req, res) => res.send('pong'));

// API para la Galería Pública
app.get('/api/public-stickers', async (req, res) => {
    const stickers = await getPublicStickers();
    res.json({
        stickers,
        botNumber: connectedBotNumber || process.env.TWILIO_PHONE_NUMBER?.replace('whatsapp:', '') || ''
    });
});

// Estado global
let connectedBotNumber = ''; 
const userStates = new Map();   
const userHistory = new Map();  
const processingUsers = new Set();
const lastStickerCache = new Map(); // Cache para comando !public

function cleanBotNumber(num) {
    if (!num) return 'StickersYa';
    // Quita prefijos comunes del bot (549 para AR)
    return num.replace(/^549/, '');
}

async function executeCommand(command, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
        exec(command, { timeout: timeoutMs }, (error, stdout, stderr) => {
            if (error) reject(error);
            else resolve(stdout);
        });
    });
}

function sanitizeInstagramUrl(url) {
    if (!url.includes('instagram.com')) return url;
    try {
        const urlObj = new URL(url);
        const pathParts = urlObj.pathname.split('/').filter(p => p);
        // Formato moderno: /p/POST_ID/ o /reel/POST_ID/
        if (pathParts[0] === 'p' || pathParts[0] === 'reel') {
            return `https://www.instagram.com/${pathParts[0]}/${pathParts[1]}/`;
        }
        // Formato legacy: /username/p/POST_ID/
        if (pathParts.length >= 3 && (pathParts[1] === 'p' || pathParts[1] === 'reel')) {
            return `https://www.instagram.com/${pathParts[1]}/${pathParts[2]}/`;
        }
    } catch (e) {}
    return url;
}

// Parsea una lista de números/rangos (e.g. "1 3 5", "1,3,5", "1-5") → array de índices 0-based
function parseIndexList(text, total) {
    const tokens = text.split(/[\s,]+/).filter(t => t.length > 0);
    const indices = new Set();
    for (const token of tokens) {
        const rangeMatch = token.match(/^(\d+)-(\d+)$/);
        if (rangeMatch) {
            const a = parseInt(rangeMatch[1]);
            const b = parseInt(rangeMatch[2]);
            for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
                if (i >= 1 && i <= total) indices.add(i - 1);
            }
        } else if (/^\d+$/.test(token)) {
            const num = parseInt(token);
            if (num >= 1 && num <= total) indices.add(num - 1);
        }
    }
    return Array.from(indices).sort((a, b) => a - b);
}

// Parsea la selección del usuario para carruseles → array de índices 0-based
// Soporta: "1", "1 3 5", "1,3,5", "1-5", "todas"/"t", "t 8,9" (todas menos), "t 1-3"
function parseCarouselSelection(text, total) {
    const clean = text.trim().toLowerCase();
    // Solo "todas" o "t" → todos
    if (/^(todas?|t)$/.test(clean)) {
        return Array.from({ length: total }, (_, i) => i);
    }
    // "t 8,9" o "todas 1-3" → todos menos los especificados
    const allExceptMatch = clean.match(/^(?:todas?|t)\s+(.+)$/);
    if (allExceptMatch) {
        const excludeSet = new Set(parseIndexList(allExceptMatch[1], total));
        return Array.from({ length: total }, (_, i) => i).filter(i => !excludeSet.has(i));
    }
    // Lista de números/rangos
    return parseIndexList(clean, total);
}

// Limpieza de disco: borra archivos de public/ no públicos mayores a 7 días
async function cleanCache() {
    const publicDir = path.join(__dirname, '../public');
    const files = fs.readdirSync(publicDir);
    const now = Date.now();
    const sevenDays = 7 * 24 * 60 * 60 * 1000;

    console.log('[Cleanup] Starting disk cleanup...');
    for (const file of files) {
        if (!file.endsWith('.webp') && !file.startsWith('temp_')) continue;
        const filePath = path.join(publicDir, file);
        const stats = fs.statSync(filePath);
        if (now - stats.mtimeMs > sevenDays) {
            // TODO: Podríamos verificar en DB si es_publico antes de borrar
            // Por ahora borramos todo lo viejo que sea temp o sticker
            fs.unlinkSync(filePath);
            console.log(`[Cleanup] Deleted: ${file}`);
        }
    }
}

/**
 * Analiza texto buscando comandos (f, z, b, tiempos, etc) de forma flexible
 */
function parseStickerOptions(text, url = '') {
    const cleanBody = text.replace(url, '').trim().toLowerCase();
    const parts = cleanBody.split(/\s+/);
    
    let options = {
        forceImage: false,
        zoom: null,
        blur: false,
        aspect: null,
        startTime: 0,
        duration: 30
    };

    // Diccionario de comandos
    const isImage = (p) => ['f', 'foto', 'image', 'img', 'estatico'].includes(p);
    const isBlur = (p) => ['b', 'blur', 'borroso', 'fondo'].includes(p);
    const isZoom = (p) => ['z', 'zoom', 'recortar', 'rellenar', 'fill'].includes(p);
    const isAspect = (p) => ['16:9', '4:3', '1:1', '9:16', '3:2'].includes(p);

    let i = 0;
    let numbersFound = [];
    
    while(i < parts.length) {
        const p = parts[i];
        if (!p) { i++; continue; }

        if (isImage(p)) {
            options.forceImage = true;
        } else if (isBlur(p)) {
            options.blur = true;
        } else if (isZoom(p)) {
            const next = parts[i+1];
            if (next) {
                const val = parseFloat(next.replace('%', ''));
                if (!isNaN(val)) {
                    options.zoom = val;
                    i++;
                } else {
                    options.zoom = 100; // Default fill
                }
            } else {
                options.zoom = 100;
            }
        } else if (isAspect(p)) {
            options.aspect = p;
        } else {
            const val = parseFloat(p);
            if (!isNaN(val)) numbersFound.push(val);
        }
        i++;
    }

    if (numbersFound.length > 0) {
        options.startTime = Math.max(0, numbersFound[0]);
        if (numbersFound[1] !== undefined) {
            options.duration = Math.min(30, Math.max(1, numbersFound[1] - options.startTime));
        }
    }

    return options;
}

// Helper para detectar bordes negros (autocrop)
async function getCropArea(inputPath) {
    try {
        // Sin -ss: analiza desde el inicio para no saltear barras presentes en el primer frame
        // threshold=32: captura barras near-black que Instagram comprime (luma hasta ~32)
        const output = await executeCommand(`"${ffmpegPath}" -i "${inputPath}" -t 3 -vf "cropdetect=32:16:0" -f null - 2>&1`);
        // cropdetect emite múltiples líneas; la última suele ser la más estable (converge en más frames)
        const matches = [...output.matchAll(/crop=([0-9]+:[0-9]+:[0-9]+:[0-9]+)/g)];
        const cropArea = matches.length ? matches[matches.length - 1][1] : null;
        if (cropArea) console.log(`[FFmpeg] CropDetect: ${cropArea}`);
        return cropArea;
    } catch (e) {
        return null;
    }
}

// Helper para convertir media a sticker
async function convertToSticker(inputPath, options = {}) {
    const { 
        startTime = 0, 
        duration = 30, 
        forceImage = false, 
        zoom = null, 
        blur = false 
    } = options;

    const timestamp = Date.now();
    const stickerFilename = `sticker_${timestamp}.webp`;
    const stickerPath = path.join(__dirname, `../public/${stickerFilename}`);

    // Detectar si es video real (excluyendo mjpeg que son fotos)
    let isVideo = false;
    if (!forceImage) {
        try {
            const mediaInfo = await new Promise((resolve) => {
                exec(`"${ffmpegPath}" -i "${inputPath}"`, (error, stdout, stderr) => resolve(stderr || stdout || ''));
            });
            // Instagram Fotos aparecen como "Video: mjpeg", los excluimos para tratarlos como fotos
            isVideo = mediaInfo.includes('Stream #0') && mediaInfo.includes('Video:') && !mediaInfo.includes('mjpeg');
        } catch (e) {}
    }

    // Deteccion de recortes (para quitar bordes negros del video original)
    const cropArea = await getCropArea(inputPath);
    const crop = cropArea ? `crop=${cropArea},` : '';

    // format=rgba SOLO para video animado (evita bordes verdes por YUV artifact).
    // Para imágenes estáticas NO usar alpha: VP8X+ALPH es incompatible con algunos decoders
    // de WhatsApp mobile → sticker invisible. Imágenes estáticas usan VP8 puro (sin alpha).
    let filter = (isVideo && !forceImage) ? `${crop}format=rgba,` : `${crop}`;

    if (isVideo && !forceImage) {
        // Duración máxima de 30s
        const finalDuration = Math.min(30, duration);
        
        // AJUSTE DINÁMICO DE COMPRESIÓN Y RESOLUCIÓN PARA WHATSAPP MOBILE (Límite < 1MB)
        let fps = 15;
        let quality = 45;
        let res = 512;
        
        if (finalDuration > 20) {
            fps = 5;      
            quality = 8;  // Muy baja para duraciones extremas
            res = 320;    // Reducir resolución es la clave del ahorro
        } else if (finalDuration > 10) {
            fps = 8;    
            quality = 20;
            res = 400;
        } else if (finalDuration > 5) {
            fps = 12;
            quality = 35;
            res = 512;
        } else {
            fps = 15;
            quality = 50;
            res = 512;
        }

        if (blur) {
            // Modo Fondo Borroso
            filter += `split[v0][v1];[v0]scale=${res}:${res}:force_original_aspect_ratio=increase,crop=${res}:${res},boxblur=20:10[bg];[v1]scale=${res}:${res}:force_original_aspect_ratio=decrease,pad=${res}:${res}:(ow-iw)/2:(oh-ih)/2:color=#00000000[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`;
        } else if (zoom !== null) {
            // Modo Zoom / Rellenar (recorte cuadrado)
            const zFactor = zoom / 100;
            filter += `scale=iw*${zFactor}:ih*${zFactor},scale=${res}:${res}:force_original_aspect_ratio=increase,crop=${res}:${res},setsar=1`;
        } else {
            // Default: centrado con padding transparente → canvas cuadrado obligatorio para WA animated sticker
            // (el cropdetect ya quitó las barras negras del contenido antes de llegar acá)
            filter += `scale=${res}:${res}:force_original_aspect_ratio=decrease,pad=${res}:${res}:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1`;
        }

        // Paleta con transparencia (necesaria para blur y default que usan canal alpha)
        if (zoom === null) {
            filter += `,split[s0][s1];[s0]palettegen=reserve_transparent=1[p];[s1][p]paletteuse=alpha_threshold=128`;
        }

        console.log(`[FFmpeg] Convirtiendo animacion: ${finalDuration}s @ ${fps}fps (${res}px, Q:${quality})`);
        await executeCommand(`"${ffmpegPath}" -ss ${startTime} -i "${inputPath}" -t ${finalDuration} -vf "${filter},fps=${fps}" -loop 0 -preset default -an -fps_mode cfr -c:v libwebp -lossless 0 -q:v ${quality} -compression_level 6 "${stickerPath}"`);

    } else {
        // IMAGEN ESTÁTICA
        // WhatsApp estira stickers estáticos no-cuadrados → siempre canvas 512x512 con alpha
        filter = `${crop}format=rgba,`;
        if (blur) {
            // Blur: fondo borroso opaco rellena el cuadrado
            filter += `split[v0][v1];[v0]scale=512:512:force_original_aspect_ratio=increase,crop=512:512,boxblur=20:10[bg];[v1]scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`;
        } else if (zoom !== null) {
            const zFactor = zoom / 100;
            filter += `scale=iw*${zFactor}:ih*${zFactor},scale=512:512:force_original_aspect_ratio=increase,crop=512:512,setsar=1`;
        } else {
            // Default: contenido a ratio natural, centrado con padding transparente en 512x512
            filter += `scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1`;
        }

        console.log(`[FFmpeg] Convirtiendo imagen estática (Modo: ${blur ? 'blur' : zoom !== null ? `zoom ${zoom}%` : 'fit'})`);
        await executeCommand(`"${ffmpegPath}" -i "${inputPath}" -vf "${filter}" -preset default -vframes 1 -c:v libwebp -lossless 0 -q:v 85 "${stickerPath}"`);
    }

    // Verificar resultado
    if (fs.existsSync(stickerPath)) {
        const stats = fs.statSync(stickerPath);
        const sizeMB = stats.size / 1024 / 1024;
        // Leer dimensiones reales del WebP del header RIFF
        try {
            const buf = fs.readFileSync(stickerPath);
            const chunkId = buf.slice(12, 16).toString();
            let w = '?', h = '?';
            if (chunkId === 'VP8X') { w = (buf.readUInt16LE(24) & 0xFFFFFF) + 1; h = (buf.readUInt16LE(27) & 0xFFFFFF) + 1; }
            else if (chunkId === 'VP8 ') { w = buf.readUInt16LE(26) & 0x3FFF; h = buf.readUInt16LE(28) & 0x3FFF; }
            else if (chunkId === 'VP8L') { const bits = buf.readUInt32LE(21); w = (bits & 0x3FFF) + 1; h = ((bits >> 14) & 0x3FFF) + 1; }
            console.log(`[FFmpeg] Sticker generado: ${sizeMB.toFixed(2)} MB | ${chunkId.trim()} ${w}x${h}`);
        } catch { console.log(`[FFmpeg] Sticker generado: ${sizeMB.toFixed(2)} MB`); }
        
        if (sizeMB > 1.0) {
            console.log('⚠️ [FFmpeg] El sticker excede 1MB. Es posible que WhatsApp no lo muestre.');
        }

        if (stats.size < 100) return null;
        return stickerFilename;
    }
    
    return null;
}

// --- Iniciar Servidor Web Express (Independiente del Bot) ---
app.listen(PORT, async () => {
    console.log(`✅ Servidor Web interno corriendo en puerto ${PORT}`);
    
    // Iniciar Ngrok automáticamente
    if (process.env.NGROK_AUTH_TOKEN) {
        try {
            console.log('📡 Iniciando túnel de Ngrok...');
            const session = await ngrok.forward({
                addr: PORT,
                authtoken: process.env.NGROK_AUTH_TOKEN,
                domain: process.env.NGROK_DOMAIN
            });
            console.log(`🚀 NGROK LISTO: ${session.url()}`);
            console.log(`🖼️  Galería disponible en: ${session.url()}/gallery.html`);
        } catch (err) {
            console.error('❌ Error al iniciar Ngrok:', err.message);
            if (err.message.includes('already online')) {
                console.log('💡 TIP: Ya hay un proceso de Ngrok usando ese dominio.');
                console.log('👉 Ejecutá este comando en otra terminal para destrabarlo:');
                console.log('   taskkill /f /im ngrok.exe');
            }
        }
    } else {
        console.log(`🖼️  Galería local en: ${PUBLIC_URL}/gallery.html`);
    }
});

// Manejo de cierre gracioso para Ngrok
process.on('SIGINT', async () => {
    await ngrok.disconnect();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    await ngrok.disconnect();
    process.exit(0);
});

async function connectToWhatsApp() {
    // 1. Obtener la última versión de WhatsApp Web para evitar el Error 405
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`[WhatsApp] Usando versión v${version.join('.')}, ¿es la última?: ${isLatest}`);

    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    
    const sock = makeWASocket({
        version, // Usar la versión obtenida
        auth: state,
        logger: pino({ level: 'silent' }), // Bajamos el ruido pero guardamos el debug local
        browser: ['StickersYa Bot', 'Chrome', '1.0.0']
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        if (qr) {
            console.log('📸 ESCANEA EL QR EN LA TERMINAL:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error instanceof Boom) 
                ? lastDisconnect.error.output?.statusCode 
                : null;
            
            console.log('--- DEBUG ERROR CONEXIÓN ---');
            console.log('Status Code:', statusCode);
            
            if (statusCode === 405) {
                console.log('❌ ERROR 405 DETECTADO: Esto suele ser por una sesión corrupta.');
                console.log('👉 ACCIÓN RECOMENDADA: Borrá la carpeta "auth_info" y volvé a escanear el QR.');
            } else if (statusCode === 440) {
                console.log('⚠️ CONFLICTO DE SESIÓN: El bot se abrió en otro lugar.');
                console.log('👉 DETENIENDO RECONEXIÓN AUTOMÁTICA para evitar bucle.');
                return; // No reconectar automáticamente en conflicto duro
            }
            console.log('Error full:', JSON.stringify(lastDisconnect?.error, null, 2));
            console.log('----------------------------');
            
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut && statusCode !== 440;
            if (shouldReconnect) {
                console.log('⏳ Intentando reconectar en 3 segundos...');
                setTimeout(() => connectToWhatsApp(), 3000);
            }
        } else if (connection === 'open') {
            console.log('✅ BOT CONECTADO DIRECTO A WHATSAPP');
            connectedBotNumber = sock.user.id.split(':')[0].split('@')[0];
            console.log(`📱 Número detectado: ${connectedBotNumber}`);
            cleanCache().catch(console.error);
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        const msg = m.messages[0];
        if (!msg.message || msg.key.fromMe) return;

        const sender = msg.key.remoteJid;
        const senderNumber = sender.split('@')[0];
        const pushName = msg.pushName || null;
        const bodyText = msg.message.conversation || msg.message.extendedTextMessage?.text || '';

        // --- Registro de Usuario y Bienvenida ---
        const { isNew, nickname } = await getOrCreateUser(senderNumber, pushName);
        
        // Identificar media (imagen/video directo)
        const messageType = Object.keys(msg.message)[0];
        const isMedia = messageType === 'imageMessage' || messageType === 'videoMessage';

        if (processingUsers.has(sender)) return;

        try {
            const cleanText = bodyText.toLowerCase().trim();
            const state = userStates.get(sender);

            // 1. Bienvenida (solo si es nuevo y no es un comando)
            if (isNew && !cleanText.startsWith('!')) {
                await sock.sendMessage(sender, { text: `Hola ${nickname}! Soy tu bot de StickersYa.\n\nEnviame cualquier link o imagen para empezar. (IG/Reels/TikTok/YT)\n\nEscribi !ayuda para ver los comandos.` });
            }

            // 2. Ayuda / Ping
            if (cleanText === '!ping') return await sock.sendMessage(sender, { text: 'pong' });
            if (cleanText === '!ayuda' || cleanText === '!a' || cleanText === 'ayuda') {
                const help = `*🤖 StickersYa - Comandos:*\n\n` +
                             `*BASICO:*\n` +
                             `- Link IG/TikTok/YT: Convierte a sticker.\n` +
                             `- Link + comandos: \n` +
                             `  • *zoom* (o *z*): Rellena el cuadrado.\n` +
                             `  • *blur* (o *b*): Fondo borroso.\n` +
                             `  • *f* (o *foto*): Sticker estático.\n` +
                             `  • *[inicio] [fin]*: Recorte de tiempo.\n\n` +
                             `*USUARIO:*\n` +
                             `- !nombre [apodo]: Cambia tu apodo.\n` +
                             `*BIBLIOTECA:*\n` +
                             `- !public: Hace público tu último sticker.\n` +
                             `- !public todo: Hace públicos TODOS tus stickers.\n` +
                             `- !galeria: Link a la web de stickers.`;
                return await sock.sendMessage(sender, { text: help });
            }

            // 3. Cambiar nombre
            if (cleanText.startsWith('!nombre ') || cleanText.startsWith('!n ')) {
                const newNickname = bodyText.split(' ').slice(1).join(' ').trim();
                if (!newNickname) return await sock.sendMessage(sender, { text: 'Uso: !nombre [tu apodo]' });
                await updateNickname(senderNumber, newNickname);
                return await sock.sendMessage(sender, { text: `Listo ${newNickname}! Apodo actualizado.` });
            }

            // 4. Solicitar sticker por ID
            if (cleanText.startsWith('!get ')) {
                const stickerId = cleanText.split(' ')[1];
                if (!stickerId) return await sock.sendMessage(sender, { text: 'Uso: !get [id]' });
                
                const filename = await getStickerById(stickerId);
                if (filename) {
                    const stickerPath = path.join(__dirname, `../public/${filename}`);
                    // Actualizar metadatos antes de reenviar
                    try {
                        const authorName = cleanBotNumber(connectedBotNumber);
                        const packName = `StickersYa 🤖 ${stickerId}`.trim();
                        if (fs.existsSync(stickerPath)) {
                            await addStickerMetadata(stickerPath, packName, authorName);
                        }
                    } catch (e) { console.warn('[EXIF] Error inyectando metadata:', e.message); }
                    
                    await sendSticker(sock, sender, filename);
                } else {
                    await sock.sendMessage(sender, { text: `❌ No encontre el sticker con ID ${stickerId}.` });
                }
                return;
            }

            // 5. Confirmacion de Bulk Public
            if (state && state.awaitingBulkPublicConfirmation) {
                if (cleanText === 'si' || cleanText === 's') {
                    await sock.sendMessage(sender, { text: '⏳ Procesando todos tus stickers anteriores...' });
                    const count = await bulkMakePublic(senderNumber);
                    userStates.delete(sender);
                    return await sock.sendMessage(sender, { text: `Listo! Se han hecho publicos ${count} stickers.` });
                } else if (cleanText === 'no' || cleanText === 'n') {
                    userStates.delete(sender);
                    return await sock.sendMessage(sender, { text: 'Entendido. Guardado automatico activado solo para los nuevos.' });
                } else {
                    return await sock.sendMessage(sender, { text: 'Por favor responde Si (s) o No (n).' });
                }
            }

            // 5. Comandos !public
            if (cleanText.startsWith('!public')) {
                const parts = cleanText.split(' ');
                const sub = parts[1];

                if (sub === 'on') {
                    userStates.set(sender, { awaitingBulkPublicConfirmation: true });
                    return await sock.sendMessage(sender, { text: 'Queres hacer todos tus anteriores stickers publicos? (Responde Si o No)' });
                }

                if (sub === 'todo' || sub === 'all') {
                    await sock.sendMessage(sender, { text: '⏳ Procesando todos tus stickers...' });
                    const count = await bulkMakePublic(senderNumber);
                    return await sock.sendMessage(sender, { text: `✅ ¡Listo! Se han hecho públicos ${count} stickers en la galería.` });
                }

                const last = lastStickerCache.get(senderNumber);
                if (!last) return await sock.sendMessage(sender, { text: 'No tienes stickers recientes.' });
                await makeStickerPublic(last.filename);
                return await sock.sendMessage(sender, { text: 'Listo! Sticker ahora es publico en la galeria.' });
            }

            // 6. RE-EDITAR ULTIMO STICKER (!)
            if (cleanText === '!' || cleanText.startsWith('! ')) {
                const last = await getLastSticker(senderNumber);
                if (!last || !last.originalUrl) {
                    return await sock.sendMessage(sender, { text: '❌ No encontré un sticker previo con link para re-editar.' });
                }

                processingUsers.add(sender);
                await sock.sendMessage(sender, { text: '⏳ Re-editando último sticker...' });
                
                const options = parseStickerOptions(bodyText, '!'); // Parsear opciones del texto (ej: "! z")
                
                // Procesar usando link original (yt-dlp -> fallback)
                await processUrlAsSticker(sock, last.originalUrl, sender, senderNumber, options);
                
                processingUsers.delete(sender);
                return;
            }

            // 7. Procesar Carrusel (si estaba bloqueado esperando número)
            if (state && state.urls && !bodyText.startsWith('http')) {
                const total = state.urls.length;
                const selectedIndices = parseCarouselSelection(cleanText, total);

                if (selectedIndices.length > 0) {
                    processingUsers.add(sender);
                    await sock.sendMessage(sender, { text: `⏳ Procesando ${selectedIndices.length === total ? 'todos' : selectedIndices.length} item(s)...` });

                    const optSuffix = (state.forceImage ? '_img' : '_vid') + (state.zoom ? `_z${state.zoom}` : '') + (state.blur ? '_b' : '');
                    for (const idx of selectedIndices) {
                        const url = state.urls[idx];
                        // Cache key estable basado en la URL original del post + índice (no CDN URL que expira)
                        const itemCacheKey = state.originalCacheKey
                            ? `${state.originalCacheKey}_item_${idx}`
                            : url + optSuffix;

                        // Verificar cache antes de descargar
                        const cachedFile = await getCachedUrl(itemCacheKey);
                        if (cachedFile && fs.existsSync(path.join(__dirname, `../public/${cachedFile}`))) {
                            console.log(`[Cache] Hit carrusel item ${idx + 1}`);
                            await sendSticker(sock, sender, cachedFile);
                            continue;
                        }

                        const filename = await downloadAndConvert(url, senderNumber, itemCacheKey, state);
                        if (filename) {
                            await sendSticker(sock, sender, filename);
                        } else {
                            await sock.sendMessage(sender, { text: `❌ No pude procesar el item ${idx + 1}.` });
                        }
                    }
                    userStates.delete(sender);
                    processingUsers.delete(sender);
                    return;
                }
            }

            // 4. Procesar Links
            const urlRegex = /(https?:\/\/[^\s]+)/g;
            const extractedUrls = bodyText.match(urlRegex);
            if (extractedUrls) {
                processingUsers.add(sender);
                await sock.sendMessage(sender, { text: '⏳ Extrayendo contenido...' });
                
                const targetUrl = sanitizeInstagramUrl(extractedUrls[0]);
                const options = parseStickerOptions(bodyText, extractedUrls[0]);
                
                await processUrlAsSticker(sock, targetUrl, sender, senderNumber, options);
                
                processingUsers.delete(sender);
                return;
            }

            // 5. Procesar Media Directa
            if (isMedia) {
                processingUsers.add(sender);
                await sock.sendMessage(sender, { text: '⏳ Convirtiendo media...' });
                
                const caption = msg.message[messageType]?.caption || '';
                const options = parseStickerOptions(caption);

                const stream = await downloadContentFromMessage(msg.message[messageType], messageType.replace('Message', ''));
                let buffer = Buffer.from([]);
                for await (const chunk of stream) { buffer = Buffer.concat([buffer, chunk]); }
                
                const tempMedia = path.join(__dirname, `../public/temp_${Date.now()}`);
                fs.writeFileSync(tempMedia, buffer);
                const filename = await convertToSticker(tempMedia, options);
                
                const mediaType = (messageType === 'videoMessage' && !options.forceImage) ? 'video' : 'image';
                const res = await saveStickerData(path.join(__dirname, `../public/${filename}`), senderNumber, null, false, mediaType, options);
                const stickerId = res || '';
                
                // Metadatos con ID y numero limpio
                try {
                    const authorName = cleanBotNumber(connectedBotNumber);
                    const packName = `StickersYa 🤖 ${stickerId}`.trim();
                    await addStickerMetadata(path.join(__dirname, `../public/${filename}`), packName, authorName);
                } catch (e) { console.warn('[EXIF] Error inyectando metadata:', e.message); }

                // Guardar en cache para !public
                lastStickerCache.set(senderNumber, { filename, dbId: stickerId, mediaType });
                
                await sendSticker(sock, sender, filename);
                fs.unlinkSync(tempMedia);
                processingUsers.delete(sender);
            }

        } catch (err) {
            console.error('[Bot Error]', err);
            processingUsers.delete(sender);
        }
    });

    // Helper interno para descargar url directa y convertir
    async function downloadAndConvert(url, num, originalUrl, options) {
        const temp = path.join(__dirname, `../public/temp_direct_${Date.now()}`);
        try {
            console.log('[Download] Iniciando descarga:', url.substring(0, 50) + '...');
            // Timeout de 30s para curl
            await executeCommand(`curl -s -L --max-time 30 "${url}" -o "${temp}"`);
            
            if (!fs.existsSync(temp) || fs.statSync(temp).size < 100) {
                console.log('[Download] Error: Archivo vacío o no descargado.');
                return null;
            }

            const filename = await convertToSticker(temp, options);
            
            const isAnim = filename && filename.includes('sticker_') && !options.forceImage; 
            const mediaType = isAnim ? 'video' : 'image';
            const res = await saveStickerData(path.join(__dirname, `../public/${filename}`), num, originalUrl, false, mediaType, options);
            const stickerId = res || '';
            
            // Metadatos con ID y numero limpio
            try {
                const authorName = cleanBotNumber(connectedBotNumber);
                const packName = `StickersYa 🤖 ${stickerId}`.trim();
                await addStickerMetadata(path.join(__dirname, `../public/${filename}`), packName, authorName);
            } catch (e) { console.warn('[EXIF] Error inyectando metadata:', e.message); }

            lastStickerCache.set(num, { filename, dbId: stickerId, mediaType });

            return filename;
        } catch (e) {
            console.error('[Download Error]', e);
            return null;
        } finally {
            if (fs.existsSync(temp)) fs.unlinkSync(temp);
        }
    }

    // Procesa una URL (link o directo) hacia sticker
    async function processUrlAsSticker(sock, targetUrl, sender, senderNumber, options) {
        // --- CACHE CHECK ---
        const cacheKey = targetUrl + (options.forceImage ? '_img' : '_vid') + (options.zoom ? `_z${options.zoom}` : '') + (options.blur ? '_b' : '');
        const cachedFile = await getCachedUrl(cacheKey);
        if (cachedFile && fs.existsSync(path.join(__dirname, `../public/${cachedFile}`))) {
            console.log('[Cache] Hit for:', targetUrl);
            await sendSticker(sock, sender, cachedFile);
            return;
        }

        // Si la URL parece un link directo (de fallback o carrusel), usamos downloadAndConvert directamente
        if (targetUrl.includes('fbcdn.net') || targetUrl.includes('cdninstagram.com')) {
            const filename = await downloadAndConvert(targetUrl, senderNumber, cacheKey, options);
            if (filename) await sendSticker(sock, sender, filename);
            return;
        }

        // Si es un link de plataforma (IG/TT/YT), usamos YT-DLP -> Fallback
        const timestamp = Date.now();
        const downloadPath = path.join(__dirname, `../public/temp_${timestamp}`);
        try {
            // Posts de Instagram (/p/) pueden ser carruseles: saltar yt-dlp e ir al fallback
            if (targetUrl.match(/instagram\.com\/p\//)) {
                throw new Error('Instagram post detected, using IG fallback for carousel support');
            }
            console.log('[yt-dlp] Intentando descargar:', targetUrl);
            await ytDlp(targetUrl, { 
                f: "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best", 
                o: downloadPath, 
                ffmpegLocation: ffmpegPath,
                noCheckCertificates: true,
                noWarnings: true
            });
            
            if (fs.existsSync(downloadPath) && fs.statSync(downloadPath).size > 100) {
                console.log('[yt-dlp] Descarga exitosa. Convirtiendo a sticker...');
                const filename = await convertToSticker(downloadPath, options);
                
                const isAnim = filename && filename.includes('sticker_') && !options.forceImage; 
                const mediaType = isAnim ? 'video' : 'image';

                const res = await saveStickerData(path.join(__dirname, `../public/${filename}`), senderNumber, cacheKey, false, mediaType, options);
                const stickerId = res || '';
                
                // Metadatos con ID y numero limpio
                try {
                    const authorName = cleanBotNumber(connectedBotNumber);
                    const packName = `StickersYa 🤖 ${stickerId}`.trim();
                    await addStickerMetadata(path.join(__dirname, `../public/${filename}`), packName, authorName);
                } catch (e) { console.warn('[EXIF] Error inyectando metadata:', e.message); }

                lastStickerCache.set(senderNumber, { filename, dbId: stickerId, mediaType });
                await sendSticker(sock, sender, filename);
                if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);
            } else {
                if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);
                throw new Error('Archivo no válido');
            }
        } catch (e) {
            console.log('[yt-dlp] Falló. Usando Instagram Fallback para:', targetUrl);
            const igData = await instagramGetUrl(targetUrl);
            if (igData?.url_list?.length > 0) {
                console.log(`[IG Fallback] Encontrado(s) ${igData.url_list.length} items.`);
                if (igData.url_list.length === 1) {
                    const filename = await downloadAndConvert(igData.url_list[0], senderNumber, cacheKey, options);
                    if (filename) await sendSticker(sock, sender, filename);
                } else {
                    userStates.set(sender, { urls: igData.url_list, originalCacheKey: cacheKey, ...options });
                    const n = igData.url_list.length;
                    await sock.sendMessage(sender, { text: `📸 Carrusel de ${n} items. ¿Cuáles querés?\n• Un número: *3*\n• Varios: *1 3 5* o *1,3,5*\n• Rango: *1-5*\n• Todos: *todas* o *t*\n• Todos menos: *t 2,4* o *t 1-3*` });
                }
            } else {
                console.log('[IG Fallback] No se pudo obtener URLs de:', targetUrl);
                await sock.sendMessage(sender, { text: '❌ No pude procesar este link. Verificá que sea público.' });
            }
        }
    }

    // Enviar sticker y registrar en historial
    async function sendSticker(sock, jid, filename) {
        const filePath = path.join(__dirname, `../public/${filename}`);
        if (!fs.existsSync(filePath)) return;
        const buffer = fs.readFileSync(filePath);
        // Detectar si el WebP es animado (chunk VP8X con flag de animación)
        const isAnimated = buffer.slice(12, 16).toString() === 'VP8X' && (buffer[20] & 0x02) !== 0;
        await sock.sendMessage(jid, { sticker: buffer, isAnimated, mimetype: 'image/webp' });
        if (!userHistory.has(jid)) userHistory.set(jid, []);
        userHistory.get(jid).push(filename);
    }
}

connectToWhatsApp().catch(err => console.error('CRITICAL:', err));
