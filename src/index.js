const express = require('express');
const { logReport, saveSticker } = require('./services/supabase');
const twilio = require('twilio');
const ngrok = require('@ngrok/ngrok');
require('dotenv').config();
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');
const { exec } = require('child_process');
const fs = require('fs');
const ytDlp = require('yt-dlp-exec');
const ffmpegPath = require('ffmpeg-static');
const { instagramGetUrl } = require('instagram-url-direct');

// Twilio Client for async messaging
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
const TWILIO_NUMBER = process.env.TWILIO_PHONE_NUMBER || 'whatsapp:+14155238886';

/* 
  --- NOTA DE ARQUITECTURA / FUTURA MIGRACIÓN ---
  Si decides dejar Twilio para evitar el Sandbox (join) y los costos, 
  puedes migrar a librerías de conexión directa (QR) como:
  - Baileys (https://github.com/WhiskeySockets/Baileys)
  - WhatsApp-web.js (https://github.com/pedroslopez/whatsapp-web.js)
  
  Esto permitiría que cualquier usuario te escriba sin el 'join', usando un 
  chip/número propio. El motor de procesamiento de stickers, carruseles 
  y la integración con Supabase que construimos aquí es compatible con 
  esa migración. Solo cambiaría la recepción del mensaje.
*/

// --- Configuración de Stickers ---
// Zoom/Recortar para llenar el cuadrado (sin barras)
// Zoom/Recortar para llenar el cuadrado (sin barras)
const FFMPEG_FILTER_CROP = 'fps=15,scale=512:512:flags=lanczos:force_original_aspect_ratio=increase,crop=512:512,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse';
// Ajustar con barras transparentes (original)
const FFMPEG_FILTER_PAD = 'fps=15,scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=white@0.0,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse';

// --- Global State para Carruseles, Historia y Config ---
const userStates = new Map();   // sender -> { urls: [...] }
const userHistory = new Map();  // sender -> [{ path, url }] (últimos 10)
const userConfigs = new Map();  // sender -> { autoPublic: false }
const processingUsers = new Set(); // sender (evita procesar 2 veces al mismo tiempo)

// Helper para agregar a la historia (máx 10)
function addToHistory(sender, item) {
    if (!userHistory.has(sender)) userHistory.set(sender, []);
    const history = userHistory.get(sender);
    history.push(item);
    if (history.length > 10) history.shift();
}

function getHelpMessage() {
    return `🤖 *StickersYa - Comandos Disponibles:*

✅ *Básicos:*
• Envía cualquier imagen o video para convertirlo.
• Envía un link de Instagram (Reels/Post) para descargarlo.
• *!ping*: Prueba mi conexión.
• *!ayuda*: Muestra esta lista.

📸 *Carruseles:*
• *[número]*: Elige una imagen del álbum.
• *todas* o *t*: Convierte todo el álbum a stickers.

🌟 *Biblioteca Pública (Supabase):*
• *!public*: Hace público el ÚLTIMO sticker generado.
• *!public last [X]*: Hace públicos los últimos X stickers.
• *!public on*: Activa el guardado público automático.
• *!public off*: Desactiva el guardado automático.`;
}

// --- Manejo de la memoria caché para Simuladores ---
const SIMULATOR_ID = 'web-simulator';

// Helper para limpiar URLs de Instagram con nombres de usuario
function sanitizeInstagramUrl(url) {
    if (!url.includes('instagram.com')) return url;
    try {
        const urlObj = new URL(url);
        const pathParts = urlObj.pathname.split('/').filter(p => p);
        
        // Si el link tiene formato /usuario/p/ID/ o /usuario/reel/ID/
        // lo convertimos a /p/ID/ o /reel/ID/
        if (pathParts.length >= 3 && (pathParts[1] === 'p' || pathParts[1] === 'reel')) {
            urlObj.pathname = `/${pathParts[1]}/${pathParts[2]}/`;
            return urlObj.toString();
        }
    } catch (e) {
        console.error('Error sanitizing URL:', e);
    }
    return url;
}

// --- Express Server Setup ---
const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
// Twilio sends data as application/x-www-form-urlencoded
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, '../public'))); // Serve static files

// Store the active public url
let activePublicUrl = `http://localhost:${PORT}`;

function executeCommand(command, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        exec(command, { timeout: timeoutMs }, (error, stdout, stderr) => {
            if (error) {
                console.error(`exec error: ${error}`);
                reject(error);
                return;
            }
            resolve(stdout);
        });
    });
}

// Helper para convertir cualquier media url a WebP con control de tiempo
async function convertMediaUrlToSticker(mediaUrl, activePublicUrl, req, startTime = 0, duration = 60) {
    const timestamp = Date.now();
    const downloadPath = path.join(__dirname, `../public/temp_${timestamp}`);
    const stickerFilename = `sticker_${timestamp}.webp`;
    const stickerPath = path.join(__dirname, `../public/${stickerFilename}`);

    try {
        console.log(`[RAW-DEBUG] Starting process for: ${mediaUrl} (Time: ${startTime}s, Dur: ${duration}s)`);
        const curlCmd = `curl -s -v -L -A "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36" "${mediaUrl}" -o "${downloadPath}"`;
        await executeCommand(curlCmd);
        
        if (!fs.existsSync(downloadPath)) throw new Error('Download failed: File not found on disk.');
        const stats = fs.statSync(downloadPath);
        if (stats.size < 100) throw new Error('Download failed: File too small.');

        // Intentar detectar si es imagen o video usando ffmpeg -i
        let isVideo = false;
        try {
            const mediaInfo = await new Promise((resolve) => {
                exec(`"${ffmpegPath}" -i "${downloadPath}"`, (error, stdout, stderr) => {
                    resolve(stderr || stdout || '');
                });
            });
            isVideo = mediaInfo.includes('Stream #0') && mediaInfo.includes('Video:');
        } catch (e) {
            console.log('[RAW-DEBUG] Metadata check failed or error:', e.message);
        }
        
        if (!isVideo && (mediaUrl.includes('video') || mediaUrl.includes('reel') || mediaUrl.includes('.mp4'))) {
            isVideo = true;
        }
        
        if (isVideo) {
            // Video: Usamos -ss (inicio) ANTES de -i para rapidez, y -t (duración) después
            const convCmd = `"${ffmpegPath}" -ss ${startTime} -i "${downloadPath}" -t ${duration} -vf "${FFMPEG_FILTER_CROP}" -loop 0 -preset default -an -fps_mode cfr "${stickerPath}"`;
            console.log(`[RAW-DEBUG] Executing Video Conversion: ${convCmd}`);
            await executeCommand(convCmd, 180000); // 180s timeout para videos de 60s
        } else {
            const imgCmd = `"${ffmpegPath}" -i "${downloadPath}" -vf "scale=512:512:force_original_aspect_ratio=increase,crop=512:512" -preset default -vframes 1 "${stickerPath}"`;
            await executeCommand(imgCmd, 30000);
        }
        
        if (!fs.existsSync(stickerPath)) throw new Error('FFmpeg failed: Sticker file not created.');
        if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);

        let currentPublicUrl = activePublicUrl;
        if (!currentPublicUrl.includes('ngrok') && req.headers['x-forwarded-proto']) {
            currentPublicUrl = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
        }
        
        const finalUrl = `${currentPublicUrl}/${stickerFilename}`;
        console.log(`[RAW-DEBUG] Final Sticker Public URL: ${finalUrl}`);
        const result = { url: finalUrl, path: stickerPath };
        
        const sender = req.body.From || SIMULATOR_ID;
        const config = userConfigs.get(sender);
        if (config && config.autoPublic) {
            saveSticker(stickerPath, sender, { platform: 'auto' }).catch(e => console.error('Auto-public error:', e));
        }

        return result;
    } catch (err) {
        console.error(`[RAW-DEBUG] CRITICAL ERROR in conversion:`, err.message);
        if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);
        if (fs.existsSync(stickerPath)) fs.unlinkSync(stickerPath);
        throw err;
    }
}

// Simulation Endpoint
app.post('/api/simulate', async (req, res) => {
    let { url } = req.body;
    url = url ? url.trim() : '';
    console.log('[Simulation] Received Input:', url);

    if (!url) {
        return res.status(400).json({ error: 'URL is required' });
    }

    url = sanitizeInstagramUrl(url);

    // --- MANEJO DE COMANDOS EXTRA (Simulación) ---
    const inputClean = url.toLowerCase();
    
    if (inputClean === '!ayuda') {
        return res.json({ success: true, message: getHelpMessage(), mediaType: 'text' });
    }

    if (inputClean.startsWith('!public')) {
        const parts = inputClean.split(' ');
        const sub = parts[1]; // on, off, last, or empty

        if (sub === 'on' || sub === 'auto') {
            userConfigs.set(SIMULATOR_ID, { autoPublic: true });
            return res.json({ success: true, message: '✅ Guardado automático ACTIVADO.' });
        }
        if (sub === 'off') {
            userConfigs.set(SIMULATOR_ID, { autoPublic: false });
            return res.json({ success: true, message: '❌ Guardado automático DESACTIVADO.' });
        }
        if (sub === 'last' || (!isNaN(parseInt(sub)) && parts.length > 1)) {
            const count = parseInt(parts[2] || sub) || 1;
            const history = userHistory.get(SIMULATOR_ID) || [];
            if (history.length === 0) return res.json({ success: false, error: 'No hay historial para publicar.' });
            
            const toProcess = history.slice(-Math.min(count, history.length));
            for (const item of toProcess) {
                await saveSticker(item.path, SIMULATOR_ID, { platform: 'web-bulk' });
            }
            return res.json({ success: true, message: `✅ Se han publicado ${toProcess.length} stickers.` });
        }

        // Default !public (último)
        const history = userHistory.get(SIMULATOR_ID) || [];
        const last = history[history.length - 1];
        if (!last) return res.json({ success: false, error: 'No hay ningún sticker reciente para hacer público.' });
        
        const result = await saveSticker(last.path, SIMULATOR_ID, { platform: 'web' });
        if (result.error) return res.json({ success: false, error: 'Error al subir a Supabase: ' + result.error });
        
        return res.json({ success: true, message: `¡Sticker guardado con éxito! ID: ${result.data.id}`, stickerUrl: last.url });
    }

    try {
        // --- MANEJO DE ESTADO (CARRUSEL) ---
        const state = userStates.get(SIMULATOR_ID);
        if (state && !url.startsWith('http')) {
            const input = url.toLowerCase();
            if (input === 'todas' || input === 't' || input === 'all') {
                userStates.delete(SIMULATOR_ID);
                const results = [];
                for (const mediaUrl of state.urls) {
                    const stickerUrl = await convertMediaUrlToSticker(mediaUrl, activePublicUrl, req);
                    results.push(stickerUrl);
                }
                return res.json({ success: true, message: '¡Todas las imágenes procesadas!', stickerUrl: results[0], allStickers: results, mediaType: 'sticker' });
            }

            const index = parseInt(url) - 1;
            if (isNaN(index) || index < 0 || index >= state.urls.length) {
                return res.json({ success: false, error: `Número inválido. Por favor, envía un número entre 1 y ${state.urls.length} o escribe 'todas'.` });
            }
            // Elegir URL y limpiar estado
            const directMediaUrl = state.urls[index];
            userStates.delete(SIMULATOR_ID);
            
            console.log('Simulation user chose index', index);
            const { url: stickerUrl, path: stickerPath } = await convertMediaUrlToSticker(directMediaUrl, activePublicUrl, req);
            addToHistory(SIMULATOR_ID, { path: stickerPath, url: stickerUrl });
            return res.json({ success: true, message: 'Sticker generado desde carrusel!', stickerUrl, mediaType: 'sticker' });
        }

        logReport('simulation', `Simulated sticker request for: ${url}`);

        const timestamp = Date.now();
        const downloadPath = path.join(__dirname, `../public/temp_${timestamp}.mp4`);
        const stickerFilename = `sticker_${timestamp}.webp`;
        const stickerPath = path.join(__dirname, `../public/${stickerFilename}`);

        try {
            console.log('Downloading with yt-dlp...');
            await ytDlp(url, {
                f: "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
                o: downloadPath,
                ffmpegLocation: ffmpegPath,
                noWarnings: true
            });

            if (!fs.existsSync(downloadPath)) throw new Error('yt-dlp failed to create output file.');

            console.log('Converting...');
            await executeCommand(`"${ffmpegPath}" -i "${downloadPath}" -vf "${FFMPEG_FILTER_CROP}" -loop 0 -preset default -an -fps_mode cfr "${stickerPath}"`, 120000);
            
            if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);

            let currentPublicUrl = activePublicUrl;
            if (!currentPublicUrl.includes('ngrok') && req.headers['x-forwarded-proto']) {
                currentPublicUrl = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
            }

            const stickerUrl = `${currentPublicUrl}/${stickerFilename}`;
            addToHistory(SIMULATOR_ID, { path: stickerPath, url: stickerUrl });
            
            // Auto-public
            const config = userConfigs.get(SIMULATOR_ID);
            if (config && config.autoPublic) saveSticker(stickerPath, SIMULATOR_ID, { platform: 'web-auto' });

            res.json({ success: true, message: 'Sticker generado!', stickerUrl, mediaType: 'sticker' });

        } catch (ytError) {
            if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);

            const errStr = (ytError.stderr || '') + ' ' + (ytError.message || '') + ' ' + (ytError.stdout || '');
            const isNoVideo = errStr.includes('There is no video in this post');
            const isExtractorError = errStr.includes('extractor error') || errStr.includes('KeyError');
            
            if (isNoVideo || isExtractorError) {
                console.log('yt-dlp falló (no video o extractor error). Intentando con instagram-url-direct...');
                const igData = await instagramGetUrl(url);
                if (igData && igData.url_list && igData.url_list.length > 0) {
                    if (igData.url_list.length === 1) {
                        const { url: stickerUrl, path: stickerPath } = await convertMediaUrlToSticker(igData.url_list[0], activePublicUrl, req);
                        addToHistory(SIMULATOR_ID, { path: stickerPath, url: stickerUrl });
                        return res.json({ success: true, message: 'Sticker generado desde imagen única!', stickerUrl, mediaType: 'sticker' });
                    } else {
                        // Es un carrusel
                        userStates.set(SIMULATOR_ID, { urls: igData.url_list });
                        return res.json({ 
                            success: true, 
                            message: `Este carrusel tiene ${igData.url_list.length} imágenes. Responde con el número (1-${igData.url_list.length}) o escribe 'todas' para procesar el álbum completo.`, 
                            mediaType: 'text' 
                        });
                    }
                } else {
                    return res.status(500).json({ error: 'No se pudo obtener la imagen del post de Instagram.' });
                }
            } else if (errStr.includes('Login required') || errStr.includes('Sign in')) {
                return res.status(500).json({ error: 'Instagram está bloqueando la descarga (requiere inicio de sesión). Intenta con otro video.' });
            } else {
                throw ytError; // Lanza cualquier otro error
            }
        }
    } catch (error) {
        console.error('[Simulation] Error:', error);
        res.status(500).json({ error: 'Failed to process URL: ' + error.message });
    }
});

// --- Twilio Webhook Endpoint ---
app.post('/api/twilio-webhook', async (req, res) => {
    const twilioMsg = req.body;
    const bodyText = (twilioMsg.Body || '').trim();
    const sender = twilioMsg.From;
    const myNumber = twilioMsg.To || TWILIO_NUMBER; // Usamos el número al que llegó el mensaje
    const mediaUrl = twilioMsg.MediaUrl0;
    const mediaType = twilioMsg.MediaContentType0 || '';
    
    console.log(`[Twilio] Received message from ${sender} to ${myNumber}: ${bodyText} (Type: ${mediaType})`);

    // --- FILTRO DE BASURA ---
    // Ignoramos stickers (image/webp) y otros archivos no soportados
    if (mediaType.includes('webp') || (mediaType && !mediaType.startsWith('image/') && !mediaType.startsWith('video/'))) {
        console.log(`[Twilio] Basura detectada (${mediaType}), ignorando.`);
        return res.status(200).send('OK');
    }

    const twiml = new twilio.twiml.MessagingResponse();
    const isNewUser = !userConfigs.has(sender);

    if (isNewUser) {
        userConfigs.set(sender, { autoPublic: false });
    }

    try {
        // --- MANEJO DE ESTADO "OCUPADO" ---
        if (processingUsers.has(sender)) {
            console.log(`[Twilio] Ignorando mensaje de ${sender} (ya está procesando)`);
            twiml.message('⏳ Por favor, espera a que termine tu sticker anterior antes de enviar otro.');
            return res.type('text/xml').send(twiml.toString());
        }

        // --- MANEJO DE SALUDOS Y AYUDA ---
        const greetings = ['hola', 'buenos dias', 'buenas tardes', 'buenas noches', 'hi', 'hello', 'inicio'];
        const isGreeting = greetings.includes(bodyText.toLowerCase());

        if (isGreeting || isNewUser || bodyText === '!ayuda' || bodyText === '!ping') {
            let msg = '';
            if (bodyText === '!ping') msg = 'pong';
            else if (bodyText === '!ayuda') msg = getHelpMessage();
            else msg = `¡Hola! 👋 Soy el bot de *StickersYa*.\n\nEnvíame un link de Instagram (Post/Reel), TikTok o YouTube y lo convertiré en sticker al instante.\n\nEscribe *!ayuda* para ver qué más puedo hacer.`;
            
            if (isGreeting || bodyText === '!ayuda' || bodyText === '!ping') {
                twiml.message(msg);
                return res.type('text/xml').send(twiml.toString());
            }
            twiml.message(msg);
        }

        // --- MANEJO DE COMANDOS !PUBLIC ---
        if (bodyText.toLowerCase().startsWith('!public')) {
            const parts = bodyText.toLowerCase().split(' ');
            const sub = parts[1];
            if (sub === 'on' || sub === 'auto') {
                userConfigs.set(sender, { autoPublic: true });
                twiml.message('✅ Guardado automático ACTIVADO.');
            } else if (sub === 'off') {
                userConfigs.set(sender, { autoPublic: false });
                twiml.message('❌ Guardado automático DESACTIVADO.');
            } else if (sub === 'last' || (!isNaN(parseInt(sub)) && parts.length > 1)) {
                const count = parseInt(parts[2] || sub) || 1;
                const history = userHistory.get(sender) || [];
                if (history.length === 0) {
                    twiml.message('No tienes historial de stickers.');
                } else {
                    const toProcess = history.slice(-Math.min(count, history.length));
                    twiml.message(`Subiendo tus últimos ${toProcess.length} stickers...`);
                    for (const item of toProcess) {
                        try {
                            await saveSticker(item.path, sender, { platform: 'whatsapp-bulk' });
                        } catch (e) { console.error('Error saving bulk:', e); }
                    }
                }
            } else {
                const history = userHistory.get(sender) || [];
                const last = history[history.length - 1];
                if (!last) twiml.message('No tienes un sticker reciente.');
                else {
                    twiml.message('Subiendo sticker a la biblioteca pública...');
                    const result = await saveSticker(last.path, sender, { platform: 'whatsapp' });
                    if (result.error) twiml.message('Error al guardar: ' + result.error);
                    else twiml.message(`¡LISTO! ID: ${result.data.id}`);
                }
            }
            return res.type('text/xml').send(twiml.toString());
        }

        // --- MANEJO DE MEDIA / LINKS (PROCESAMIENTO ASÍNCRONO) ---
        const urlRegex = /(https?:\/\/[^\s]+)/g;
        const extractedUrls = bodyText.match(urlRegex);
        const state = userStates.get(sender);

        const isMedia = !!mediaUrl;
        const isUrl = extractedUrls && extractedUrls.length > 0;
        const isCarouselSelection = state && (bodyText.toLowerCase() === 'todas' || bodyText.toLowerCase() === 't' || (!isNaN(parseInt(bodyText))));

        if (isMedia || isUrl || isCarouselSelection) {
            processingUsers.add(sender);
            twiml.message('⏳ Generando tu sticker... Por favor espera un momento.');
            res.type('text/xml').send(twiml.toString());

            // Fondo con manejo robusto de errores
            (async () => {
                try {
                    let stickersToSend = [];

                    if (isCarouselSelection) {
                        if (bodyText.toLowerCase() === 'todas' || bodyText.toLowerCase() === 't' || bodyText.toLowerCase() === 'all') {
                            for (const dUrl of state.urls) {
                                try {
                                    const { url: sUrl, path: sPath } = await convertMediaUrlToSticker(dUrl, activePublicUrl, req, state.startTime, state.duration);
                                    addToHistory(sender, { path: sPath, url: sUrl });
                                    stickersToSend.push(sUrl);
                                } catch (e) { console.error('Carousel item fail:', e); }
                            }
                            userStates.delete(sender);
                        } else {
                            const index = parseInt(bodyText) - 1;
                            if (index >= 0 && index < state.urls.length) {
                                try {
                                    const { url: sUrl, path: sPath } = await convertMediaUrlToSticker(state.urls[index], activePublicUrl, req, state.startTime, state.duration);
                                    addToHistory(sender, { path: sPath, url: sUrl });
                                    stickersToSend.push(sUrl);
                                    userStates.delete(sender);
                                } catch (e) { console.error('Selection fail:', e); }
                            }
                        }
                    } else if (isMedia) {
                        try {
                            const { url: sUrl, path: sPath } = await convertMediaUrlToSticker(mediaUrl, activePublicUrl, req); // Sin tiempos para media directa usualmente
                            addToHistory(sender, { path: sPath, url: sUrl });
                            stickersToSend.push(sUrl);
                        } catch (e) { console.error('Media download fail:', e); }
                    } else if (isUrl) {
                        let targetUrl = sanitizeInstagramUrl(extractedUrls[0]);
                        
                        // --- PARSEO DE TIEMPOS (SS EE) ---
                        let startTime = 0;
                        let duration = 60;
                        const timeParts = bodyText.replace(extractedUrls[0], '').trim().split(/\s+/);
                        if (timeParts.length >= 1 && !isNaN(parseInt(timeParts[0]))) {
                            startTime = Math.max(0, parseInt(timeParts[0]));
                            if (timeParts.length >= 2 && !isNaN(parseInt(timeParts[1]))) {
                                const endTime = parseInt(timeParts[1]);
                                duration = Math.min(60, Math.max(1, endTime - startTime));
                            }
                        }

                        const timestamp = Date.now();
                        const downloadPath = path.join(__dirname, `../public/temp_${timestamp}`);
                        const stickerFilename = `sticker_${timestamp}.webp`;
                        const stickerPath = path.join(__dirname, `../public/${stickerFilename}`);

                        try {
                            console.log(`[yt-dlp] Downloading: ${targetUrl} (Start: ${startTime}, Dur: ${duration})`);
                            await ytDlp(targetUrl, { f: "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best", o: downloadPath, ffmpegLocation: ffmpegPath, noWarnings: true });
                            
                            if (fs.existsSync(downloadPath)) {
                                let isVideo = true;
                                try {
                                    const mediaInfo = await new Promise((resolve) => {
                                        exec(`"${ffmpegPath}" -i "${downloadPath}"`, (error, stdout, stderr) => { resolve(stderr || stdout || ''); });
                                    });
                                    if (!(mediaInfo.includes('Stream #0') && mediaInfo.includes('Video:'))) isVideo = false;
                                } catch (e) {}

                                console.log(`[Media] ${isVideo ? 'Video' : 'Image'} detected via yt-dlp. Converting...`);
                                
                                if (isVideo) {
                                    await executeCommand(`"${ffmpegPath}" -ss ${startTime} -i "${downloadPath}" -t ${duration} -vf "${FFMPEG_FILTER_CROP}" -loop 0 -preset default -an -fps_mode cfr "${stickerPath}"`, 180000);
                                } else {
                                    await executeCommand(`"${ffmpegPath}" -i "${downloadPath}" -vf "scale=512:512:force_original_aspect_ratio=increase,crop=512:512" -preset default -vframes 1 "${stickerPath}"`, 30000);
                                }
                                
                                if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);
                                
                                let currentPublicUrl = activePublicUrl;
                                if (!currentPublicUrl.includes('ngrok') && req.headers['x-forwarded-proto']) {
                                    currentPublicUrl = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
                                }
                                const sUrl = `${currentPublicUrl}/${stickerFilename}`;
                                addToHistory(sender, { path: stickerPath, url: sUrl });
                                stickersToSend.push(sUrl);
                            } else {
                                throw new Error('yt-dlp produced no output');
                            }
                        } catch (ytErr) {
                            if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);
                            console.log('[yt-dlp] Fallback to direct download...');
                            
                            try {
                                const igData = await instagramGetUrl(targetUrl);
                                if (igData && igData.url_list && igData.url_list.length > 0) {
                                    if (igData.url_list.length === 1) {
                                        const { url: sUrl, path: sPath } = await convertMediaUrlToSticker(igData.url_list[0], activePublicUrl, req, startTime, duration);
                                        addToHistory(sender, { path: sPath, url: sUrl });
                                        stickersToSend.push(sUrl);
                                    } else {
                                        // Para carruseles, guardamos los tiempos en el estado para cuando elija una
                                        userStates.set(sender, { urls: igData.url_list, startTime, duration });
                                        await twilioClient.messages.create({
                                            from: myNumber,
                                            to: sender,
                                            body: `Carrusel de ${igData.url_list.length}. Responde (1-${igData.url_list.length}) o 'todas'. (Tiempos: ${startTime}s-${startTime+duration}s)`
                                        });
                                    }
                                } else {
                                    await twilioClient.messages.create({ from: myNumber, to: sender, body: '❌ No pude encontrar contenido.' });
                                }
                            } catch (innerEg) {
                                console.error('Fallback IG error:', innerEg);
                                await twilioClient.messages.create({ from: myNumber, to: sender, body: '❌ Error al extraer de Instagram.' });
                            }
                        }
                    }

                    // Enviar los stickers
                    if (stickersToSend.length === 0 && !userStates.has(sender)) {
                        await twilioClient.messages.create({ from: myNumber, to: sender, body: '❌ No se pudo generar el sticker. Revisa que el link sea público.' });
                    }

                    for (const sUrl of stickersToSend) {
                        try {
                            console.log(`[RAW-DEBUG] PRE-SEND: From=${myNumber}, To=${sender}, Media=${sUrl}`);
                            const twRes = await twilioClient.messages.create({ 
                                from: myNumber, 
                                to: sender, 
                                body: '¡Sticker generado! 🚀', // Siempre mandar un texto para asegurar entrega
                                mediaUrl: [sUrl]
                            });
                            console.log(`[RAW-DEBUG] SUCCESS: SID=${twRes.sid}, Status=${twRes.status}`);
                        } catch (e) { 
                            console.error('[RAW-DEBUG] TWILIO ERROR:', e.message); 
                            if (e.code) console.error(`[RAW-DEBUG] Error Code: ${e.code}`);
                            if (e.moreInfo) console.error(`[RAW-DEBUG] More info: ${e.moreInfo}`);
                        }
                    }
        } catch (bgError) {
                    console.error('[Background Process] Uncaught Error:', bgError);
                    try {
                        await twilioClient.messages.create({ from: myNumber, to: sender, body: '❌ Hubo un error crítico al procesar tu sticker.' });
                    } catch (e) { console.error('Could not even send error message:', e); }
                } finally {
                    processingUsers.delete(sender);
                }
            })();
            return;
        }

        twiml.message('Envíame un link o una imagen para hacer un sticker.');
        res.type('text/xml').send(twiml.toString());

    } catch (err) {
        console.error('[Twilio Global] Error:', err);
        try {
            twiml.message('Error interno en el servidor.');
            res.type('text/xml').send(twiml.toString());
        } catch (e) { res.status(500).send('Error'); }
        processingUsers.delete(sender);
    }
});

app.listen(PORT, async () => {
    console.log(`Web Server running on port ${PORT}`);

    try {
        console.log('Iniciando Ngrok...');
        const listener = await ngrok.forward({
            addr: PORT,
            authtoken: process.env.NGROK_AUTH_TOKEN,
            domain: process.env.NGROK_DOMAIN
        });
        activePublicUrl = listener.url();

        console.log(`\n========================================================`);
        console.log(`🚀 NGROK LISTO 🚀`);
        console.log(`👉 Tu servidor está público en: ${activePublicUrl}`);
        console.log(`👉 Ve a la consola de Twilio y configura el Webhook con:`);
        console.log(`   ${activePublicUrl}/api/twilio-webhook`);
        console.log(`========================================================\n`);

        process.once('SIGUSR2', async () => {
            await ngrok.disconnect();
            process.kill(process.pid, 'SIGUSR2');
        });

        process.on('SIGINT', async () => {
            await ngrok.disconnect();
            process.exit(0);
        });

    } catch (error) {
        console.error('Error iniciando Ngrok:', error);
    }
});
