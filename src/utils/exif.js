import fs from 'fs';

/**
 * Agrega metadatos EXIF (Pack Name y Author) a un archivo WebP para WhatsApp.
 * Soporta VP8 (lossy), VP8L (lossless) y VP8X (extended).
 * Para VP8/VP8L convierte a VP8X automáticamente (requerido para EXIF).
 */
export async function addStickerMetadata(inputPath, packname, author) {
    const json = {
        "sticker-pack-id": "stickersya",
        "sticker-pack-name": packname,
        "sticker-pack-publisher": author,
        "emojis": ["🤖"]
    };

    // Construir payload EXIF (TIFF header + JSON)
    const exifAttr = Buffer.from([
        0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8');
    const exif = Buffer.concat([exifAttr, jsonBuff]);
    exif.writeUIntLE(jsonBuff.length, 14, 4);

    // Construir chunk EXIF (ID + SIZE + DATA + padding par)
    const exifChunkHeader = Buffer.from('EXIF');
    const exifChunkSize = Buffer.alloc(4);
    exifChunkSize.writeUInt32LE(exif.length, 0);
    let exifChunk = Buffer.concat([exifChunkHeader, exifChunkSize, exif]);
    if (exif.length % 2 !== 0) exifChunk = Buffer.concat([exifChunk, Buffer.from([0x00])]);

    const img = fs.readFileSync(inputPath);

    if (img.slice(0, 4).toString() !== 'RIFF' || img.slice(8, 12).toString() !== 'WEBP') {
        throw new Error('El archivo no es un WebP válido.');
    }

    const chunkId = img.slice(12, 16).toString();

    // ─── VP8X (Extended): solo activar el bit EXIF y agregar chunk al final ───
    if (chunkId === 'VP8X') {
        const newRiffSize = img.length + exifChunk.length - 8;
        const newSizeBuf = Buffer.alloc(4);
        newSizeBuf.writeUInt32LE(newRiffSize, 0);

        const finalBuffer = Buffer.concat([
            img.slice(0, 4),   // 'RIFF'
            newSizeBuf,
            img.slice(8),      // 'WEBP' + chunks originales
            exifChunk
        ]);
        // Activar bit EXIF (0x08) en flags del VP8X (offset 20 en el archivo)
        finalBuffer[20] = finalBuffer[20] | 0x08;
        fs.writeFileSync(inputPath, finalBuffer);
        return true;
    }

    // ─── VP8 (lossy sin alpha) o VP8L (lossless) ─────────────────────────────
    // EXIF requiere VP8X. Hay que insertar un chunk VP8X antes del chunk de imagen.
    // Para VP8, leer dimensiones del bitstream. Para VP8L, leer del header VP8L.
    let width = 512, height = 512;

    if (chunkId === 'VP8 ') {
        // VP8 keyframe header: frame_tag(3) + start_code(3) + w(2) + h(2)
        // El chunk VP8 empieza en offset 12, datos en offset 20 (después de ID+size)
        try {
            const w = img.readUInt16LE(20 + 6) & 0x3FFF;
            const h = img.readUInt16LE(20 + 8) & 0x3FFF;
            if (w > 0 && h > 0) { width = w; height = h; }
        } catch (e) {}
    } else if (chunkId === 'VP8L') {
        // VP8L signature: 0x2F, luego 28 bits de width-1, 28 bits de height-1
        try {
            // VP8L data offset: RIFF(4)+size(4)+WEBP(4)+VP8L(4)+size(4) = 20, then signature byte
            const sig = img[20]; // debe ser 0x2F
            if (sig === 0x2F) {
                const bits = img.readUInt32LE(21);
                width  = (bits & 0x3FFF) + 1;
                height = ((bits >> 14) & 0x3FFF) + 1;
            }
        } catch (e) {}
    }

    // Construir VP8X chunk (18 bytes: 'VP8X'(4) + size(4) + flags(4) + w_minus1(3) + h_minus1(3))
    const vp8x = Buffer.alloc(18);
    vp8x.write('VP8X', 0);
    vp8x.writeUInt32LE(10, 4);       // tamaño de los datos del chunk = 10
    vp8x.writeUInt32LE(0x08, 8);     // EXIF_FLAG = 0x08
    vp8x[12] = (width - 1) & 0xFF;
    vp8x[13] = ((width - 1) >> 8) & 0xFF;
    vp8x[14] = ((width - 1) >> 16) & 0xFF;
    vp8x[15] = (height - 1) & 0xFF;
    vp8x[16] = ((height - 1) >> 8) & 0xFF;
    vp8x[17] = ((height - 1) >> 16) & 0xFF;

    // Nuevo tamaño RIFF: 'WEBP'(4) + VP8X(18) + chunk_original + EXIF
    const originalChunk = img.slice(12); // VP8_/VP8L chunk original
    const newRiffSize = 4 + vp8x.length + originalChunk.length + exifChunk.length;
    const newSizeBuf = Buffer.alloc(4);
    newSizeBuf.writeUInt32LE(newRiffSize, 0);

    const finalBuffer = Buffer.concat([
        img.slice(0, 4),    // 'RIFF'
        newSizeBuf,
        img.slice(8, 12),   // 'WEBP'
        vp8x,               // nuevo VP8X chunk
        originalChunk,      // VP8/VP8L chunk original
        exifChunk           // EXIF chunk
    ]);

    fs.writeFileSync(inputPath, finalBuffer);
    return true;
}
