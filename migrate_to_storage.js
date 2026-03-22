/**
 * migrate_to_storage.js
 * Script one-shot: sube todos los sticker_*.webp existentes a Supabase Storage
 * y actualiza el campo storage_url en la tabla stickers.
 *
 * Uso: node migrate_to_storage.js
 * (Ejecutar en el server, dentro de ~/stickersya/)
 */

import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import dotenv from 'dotenv';
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const PUBLIC_DIR = path.join(__dirname, 'public');

async function migrate() {
  // 1. Obtener todos los stickers sin storage_url
  const { data: stickers, error } = await supabase
    .from('stickers')
    .select('id, filename, storage_url')
    .is('storage_url', null)
    .order('created_at', { ascending: true });

  if (error) { console.error('Error fetching stickers:', error.message); process.exit(1); }
  console.log(`Found ${stickers.length} stickers without storage_url`);

  let uploaded = 0, skipped = 0, failed = 0;

  for (const sticker of stickers) {
    const filePath = path.join(PUBLIC_DIR, sticker.filename);

    if (!fs.existsSync(filePath)) {
      console.log(`  SKIP (no file): ${sticker.filename}`);
      skipped++;
      continue;
    }

    try {
      const fileBuffer = fs.readFileSync(filePath);
      const { error: uploadErr } = await supabase.storage
        .from('stickers')
        .upload(sticker.filename, fileBuffer, { contentType: 'image/webp', upsert: true });

      if (uploadErr) throw uploadErr;

      const { data: urlData } = supabase.storage.from('stickers').getPublicUrl(sticker.filename);
      const publicUrl = urlData?.publicUrl;

      await supabase.from('stickers').update({ storage_url: publicUrl }).eq('id', sticker.id);
      console.log(`  ✅ ${sticker.filename}`);
      uploaded++;
    } catch (e) {
      console.error(`  ❌ ${sticker.filename}: ${e.message}`);
      failed++;
    }

    // Pequeña pausa para no saturar la API
    await new Promise(r => setTimeout(r, 100));
  }

  console.log(`\nDone: ${uploaded} uploaded, ${skipped} skipped (no file on disk), ${failed} failed`);
}

migrate();
