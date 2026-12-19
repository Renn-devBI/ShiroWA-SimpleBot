# ShiroWA-SimpleBot — WhatsApp AI Agent & Media Bot

Bot WhatsApp berbasis Baileys v7 yang dilengkapi **WhatsApp AI Agent (ShiroHaru-Lyra.2)**: bisa mengobrol kontekstual dengan user, **membangun dan men-deploy website (HTML/CSS/JS, Node.js, Python) langsung dari chat**, mengelola arsip **zip/unzip** aman, serta mematikan tunnel otomatis setelah 5 jam (atau kapan saja lewat perintah manual). Dilengkapi juga fitur Sound Sticker 1–60 detik, konversi stiker (`toimg`/`tovid`), View Once (`rvo` / Auto-RVO grup), dan media downloader.

## Protected Modules (`dist-locked/`)
Modul inti **WhatsApp AI Agent** (`lib/aiAgent.js`, `workspace/`, `tools/`, `tunnel/`, `scheduler/`) didistribusikan dalam bentuk terenkripsi **AES-256-GCM** di dalam folder `dist-locked/*.enc`.
- Saat startup, `loader.js` membaca kunci 256-bit dari environment variable `AGENT_LOCK_KEY` (tidak disertakan di repositori ini).
- Tanpa `AGENT_LOCK_KEY` yang valid, bot akan berhenti dengan pesan error yang jelas — repositori publik ini disediakan sebagai referensi arsitektur bagian publik, bukan drop-in clone untuk modul AI Agent terproteksi.
- **Catatan Keamanan & Integritas**: Setiap modul terenkripsi diverifikasi ulang terhadap checksum **SHA-512 & SHA-384** di `dist-locked/integrity.json` sebelum dijalankan. Jika ada satu byte pun yang diubah, hilang, atau kuncinya salah, proses startup langsung dibatalkan (*fail-closed*).

## Cara Kerja WhatsApp AI Agent
Kirim `.shiro <permintaan>` (khusus DM untuk user biasa; DM & Grup untuk Owner):
- **Web Builder & Tunnel Deploy**: Contoh `.shiro buatkan web anime lalu deploy`. Agent membuat folder terisolasi `data/users/user-@<wa_id>/files/web-.../`, menjalankan server lokal pada port `20000–29999` (environment minimal `PATH`/`PORT` saja), lalu mengeksposnya ke publik lewat Cloudflare Quick Tunnel (fallback: `localtunnel` → `ngrok`).
- **Batas Maksimal 5 Jam & Manual Stop**: Tunnel otomatis mati setelah 5 jam (dipantau central scheduler 60 detik) dan folder dihapus kecuali user meminta menyimpan/zip (`keep: true`). User dapat menghentikan tunnel lebih awal kapan saja (misal `.shiro matikan webnya`) dengan aturan cleanup `keep` yang sama.
- **Zip / Unzip Aman**: `zip_create` mengecualikan `node_modules`, `.venv`, `__pycache__`, `.git`; `zip_extract` dilengkapi proteksi zip-slip, skip symlink, dan batas zip-bomb (maks 200 MB / 5000 entry / 50 MB per file / depth 20).
- **Batasan & Konfigurasi**: Semua limit (maks 2 tunnel aktif/user, 10 project/user, 300 MB/user, 5 deploy/jam, 10 tunnel global, `TUNNEL_TTL_MS = 5 * 60 * 60 * 1000`) dapat diatur di `config.js`.

## Setup (Bagian Publik & Deployment Pemilik)
1. Salin `env.example` menjadi `.env` dan isi variabel yang diperlukan (`WA_PHONE`, `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY`, `AI_FALLBACK_MCP_URL`, dan `AGENT_LOCK_KEY`):
   ```bash
   cp env.example .env
   ```
2. Install dependensi:
   ```bash
   npm install
   ```
3. Jalankan bot:
   ```bash
   node index.js
   ```

### Maintenance Kunci (Khusus Owner)
- Build ulang modul terenkripsi dari source lokal: `node scripts/encrypt-build.js`
- Rotasi kunci tanpa edit manual: `OLD_AGENT_LOCK_KEY=<lama> NEW_AGENT_LOCK_KEY=<baru> node scripts/rotate-key.js` (simpan cadangan offline; kehilangan kunci berarti modul terenkripsi tidak dapat dipulihkan).

## Lisensi
Lihat `LICENSE` (**All Rights Reserved**).
