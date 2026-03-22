import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;

let supabase = null;
if (supabaseUrl && supabaseKey) {
    supabase = createClient(supabaseUrl, supabaseKey);
    console.log('[Supabase] Client initialized.');
}

// Hub Supabase: shared feedback/reporting across all projects (CompraBien's instance)
const hubUrl = process.env.HUB_SUPABASE_URL;
const hubKey = process.env.HUB_SUPABASE_KEY;
let supabaseHub = null;
if (hubUrl && hubKey) {
    supabaseHub = createClient(hubUrl, hubKey);
    console.log('[Supabase Hub] Client initialized.');
}

// 1. Obtener o crear usuario (Vínculo 1 a 1 entre WhatsApp ID y UUID)
export async function getOrCreateUser(whatsappNumber, pushName = null) {
    if (!supabase) return { id: null, isNew: false, nickname: 'Anonimo' };
    try {
        let { data, error } = await supabase
            .from('users')
            .select('id, nickname, whatsapp_name')
            .eq('whatsapp_number', whatsappNumber)
            .single();

        if (error && error.code === 'PGRST116') { // No encontrado -> Nuevo usuario
            const { data: newData, error: upsertError } = await supabase
                .from('users')
                .upsert({
                    whatsapp_number: whatsappNumber,
                    ...(pushName ? { whatsapp_name: pushName } : {})
                }, { onConflict: 'whatsapp_number' })
                .select('id, nickname')
                .single();
            if (upsertError) throw upsertError;
            return { id: newData.id, isNew: true, nickname: newData.nickname };
        }
        if (error) throw error;

        // Update whatsapp_name if we have a fresh one and it changed
        if (pushName && data.whatsapp_name !== pushName) {
            supabase.from('users')
                .update({ whatsapp_name: pushName })
                .eq('whatsapp_number', whatsappNumber)
                .then(() => {}).catch(() => {}); // fire-and-forget, ignore if column missing
        }

        return { id: data.id, isNew: false, nickname: data.nickname };
    } catch (err) {
        console.error('[Supabase] Error in getOrCreateUser:', err.message);
        return { id: null, isNew: false, nickname: 'Anonimo' };
    }
}

// Actualizar apodo
export async function updateNickname(whatsappNumber, newNickname) {
    if (!supabase) return;
    try {
        await supabase
            .from('users')
            .update({ nickname: newNickname })
            .eq('whatsapp_number', whatsappNumber);
    } catch (err) {
        console.error('[Supabase] Error in updateNickname:', err.message);
    }
}

// 2. Buscar en cache de URLs
export async function getCachedUrl(originalUrl) {
    if (!supabase) return null;
    try {
        const { data, error } = await supabase
            .from('url_cache')
            .select('stickers(filename)')
            .eq('original_url', originalUrl)
            .single();
        
        if (data && data.stickers) {
            return data.stickers.filename;
        }
        return null;
    } catch (err) {
        return null; // Fallar silenciosamente hacia descarga manual
    }
}

// ── Storage Upload ─────────────────────────────────────────────────────────
// Sube un archivo al bucket 'stickers' de Supabase Storage.
// Retorna la URL pública permanente, o null si falla (el bot sigue funcionando).
// ROLLBACK: para volver al modo local, basta con no llamar esta función —
//           el campo storage_url quedará null y el dashboard usa BOT_URL como fallback.
export async function uploadToStorage(filePath, filename) {
    if (!supabase) return null;
    try {
        const fileBuffer = fs.readFileSync(filePath);
        const contentType = filename.endsWith('.webp') ? 'image/webp' : 'application/octet-stream';
        const { error } = await supabase.storage
            .from('stickers')
            .upload(filename, fileBuffer, { contentType, upsert: true });
        if (error) throw error;
        const { data } = supabase.storage.from('stickers').getPublicUrl(filename);
        return data?.publicUrl || null;
    } catch (err) {
        console.error('[Storage] Upload failed:', err.message);
        return null;
    }
}

// 3. Guardar sticker en DB y Cache
// Internamente sube a Supabase Storage y guarda la URL pública en storage_url.
// Si el bucket no existe o hay error de Storage, sigue guardando solo filename (fallback).
export async function saveStickerData(filePath, whatsappNumber, originalUrl = null, isPublic = false, mediaType = 'image', options = {}) {
    if (!supabase) return null;

    try {
        const { id: userId } = await getOrCreateUser(whatsappNumber);
        const fileName = path.basename(filePath);

        // -- Supabase Storage upload (no bloqueante si falla) --
        let storageUrl = null;
        if (fs.existsSync(filePath)) {
            storageUrl = await uploadToStorage(filePath, fileName);
            if (storageUrl) console.log(`[Storage] ✅ ${fileName}`);
        }

        // Insertar en tabla stickers
        const { data: stickerData, error: stickerError } = await supabase
            .from('stickers')
            .insert({
                user_id: userId,
                sender: whatsappNumber,
                original_sender: whatsappNumber,
                filename: fileName,
                storage_url: storageUrl,
                is_public: isPublic,
                media_type: mediaType,
                attributes: options // Recibe el objeto completo de opciones
            })
            .select('id')
            .single();

        if (stickerError) throw stickerError;

        // Si hay URL original, guardar en cache
        if (originalUrl) {
            await supabase
                .from('url_cache')
                .insert({
                    original_url: originalUrl,
                    sticker_id: stickerData.id
                });
        }

        return stickerData.id;
    } catch (err) {
        console.error('[Supabase] Error saving sticker data:', err.message);
        return null;
    }
}

// Obtener el último sticker de un usuario para re-editar
export async function getLastSticker(whatsappNumber) {
    if (!supabase) return null;
    try {
        const { data, error } = await supabase
            .from('stickers')
            .select('filename, storage_url, media_type, attributes, url_cache(original_url)')
            .eq('original_sender', whatsappNumber)
            .order('created_at', { ascending: false })
            .limit(1)
            .single();
        
        if (error) throw error;
        
        const sticker = data;
        const originalUrl = sticker.url_cache?.[0]?.original_url || null;

        return {
            filename: sticker.filename,
            storageUrl: sticker.storage_url || null,
            mediaType: sticker.media_type,
            attributes: sticker.attributes || {},
            originalUrl: originalUrl
        };
    } catch (err) {
        console.error('[Supabase] Error in getLastSticker:', err.message);
        return null;
    }
}

// 4. Hacer público un sticker existente
export async function makeStickerPublic(filename, isPublic = true) {
    if (!supabase) return;
    try {
        await supabase
            .from('stickers')
            .update({ is_public: isPublic })
            .eq('filename', filename);
    } catch (err) {
        console.error('[Supabase] Error updating public status:', err.message);
    }
}

// 5. Hacer todos los stickers de un usuario públicos
export async function bulkMakePublic(whatsappNumber) {
    if (!supabase) return 0;
    try {
        const { count, error } = await supabase
            .from('stickers')
            .update({ is_public: true })
            .eq('original_sender', whatsappNumber);
        
        if (error) throw error;
        return count || 0;
    } catch (err) {
        console.error('[Supabase] Error in bulkMakePublic:', err.message);
        return 0;
    }
}

// 6. Feedback centralizado — escribe en el Supabase hub compartido (CompraBien)
export async function logReport(category, message, metadata = {}) {
    const client = supabaseHub || supabase;
    if (!client) return;
    try {
        await client.from('feedback').insert({
            project_id: 'stickersya',
            category,
            message,
            metadata: { ...metadata, timestamp: new Date().toISOString() }
        });
    } catch (e) {
        console.error('[Supabase] logReport failed:', e.message);
    }
}

// 7. Obtener lista de stickers públicos
export async function getPublicStickers(limit = 50) {
    if (!supabase) return [];
    try {
        const { data, error } = await supabase
            .from('stickers')
            .select('id, filename, storage_url, created_at, users(nickname)')
            .eq('is_public', true)
            .order('created_at', { ascending: false })
            .limit(limit);
        
        if (error) throw error;
        return data;
    } catch (err) {
        console.error('[Supabase] Error in getPublicStickers:', err.message);
        return [];
    }
}

// 8. Obtener un sticker por ID
export async function getStickerById(id) {
    if (!supabase) return null;
    try {
        const { data, error } = await supabase
            .from('stickers')
            .select('filename')
            .eq('id', id)
            .single();
        
        if (error) throw error;
        return data?.filename || null;
    } catch (err) {
        console.error('[Supabase] Error in getStickerById:', err.message);
        return null;
    }
}
