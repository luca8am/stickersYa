# StickersYa - Technical Documentation

High-performance WhatsApp bot for high-quality sticker generation from social media links.

## 🚀 Tech Stack
- **Runtime**: Node.js (ESM)
- **WhatsApp API**: `@whiskeysockets/baileys`
- **Media Engine**: FFmpeg (`ffmpeg-static`)
- **Downloader**: `yt-dlp-exec`, `instagram-url-direct` (fallback)
- **Database**: Supabase (PostgreSQL + JSONB)
- **Frontend**: Vanilla JS / HTML / CSS (Gallery)
- **Tunneling**: Ngrok
- **Process Manager**: Nodemon (dev) / Docker (prod)

## 📊 Database Schema (Supabase)

### Table: `users`
| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | `uuid` (PK) | Unique user identifier. |
| `whatsapp_number` | `text` (Unique) | User's WhatsApp ID. |
| `nickname` | `text` | Display name (default: 'Anonimo'). |
| `created_at` | `timestamp` | Registration date. |

### Table: `stickers`
| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | `int8` (PK) | Sticker identifier. |
| `user_id` | `uuid` (FK) | Reference to `users`. |
| `sender` | `text` | Originator number. |
| `original_sender`| `text` | Original creator number. |
| `filename` | `text` | Local filename in `/public`. |
| `is_public` | `boolean` | Visible in gallery. |
| `media_type` | `text` | 'image' or 'video'. |
| `attributes` | `jsonb` | Filter flags: `{ zoom, blur, forceImage, startTime, duration }`. |
| `created_at` | `timestamp` | Generation date. |

### Table: `url_cache`
| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | `int8` (PK) | Cache identifier. |
| `original_url` | `text` (Unique) | The sanitized link + filter key. |
| `sticker_id` | `int8` (FK) | Reference to generated sticker. |

---

## 🛠️ Commands & Logic

### Command Dictionary
The bot uses a flexible dictionary for options:
- **Zoom/Fill**: `z`, `zoom`, `rellenar`, `recortar`. (Scales to fill 512x512).
- **Blur**: `b`, `blur`, `borroso`, `fondo`. (Blurred background mode).
- **Static**: `f`, `foto`, `estatico`, `img`. (Forces static sticker).
- **Time**: `[start] [end]` (e.g. `5 10`).

### Special Commands
- `! [options]`: **Re-edit** last sticker using the same original URL but different filters.
- `!public [todo/all]`: Toggle public status of stickers.
- `!nombre [nick]`: Personalize gallery presence.
- `!get [id]`: Retrieve a specific sticker from the cloud.

### FFmpeg Pipeline
1.  **Color Space**: Forces `format=rgba` early to prevent "green lines" artifacts.
2.  **Scaling**: Uses dynamic resolution (320px to 512px) based on duration to optimize weight.
3.  **Transparency**: Uses `palettegen` with `alpha_threshold=128`.
4.  **Metadata**: Custom EXIF injection with Pack Name and Author.

### Metadata de Stickers
Cada sticker incluye metadatos (EXIF) personalizados:
- **Pack Name**: `StickersYa 🤖`
- **Author**: `[Número del Bot]` (Dinámico)

## 📁 File Structure
- `src/bot.js`: Lógica principal y orquestación de FFmpeg.
- `src/services/supabase.js`: Capa de abstracción de base de datos.
- `src/utils/exif.js`: Utilidad para inyección de metadatos EXIF en WebP.
- `public/`: Galería web y archivos temporales.
- `Dockerfile`: Configuración de despliegue.
