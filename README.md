# ShiroWA-SimpleBot

Bot WhatsApp berbasis Baileys v7 yang sudah dilengkapi **WhatsApp AI Agent (ShiroHaru-Lyra.2)** — bisa diajak ngobrol, bikin & deploy website (HTML/CSS/JS, Node.js, Python) langsung dari chat, kelola file lewat zip/unzip, dan otomatis matikan tunnel setelah 5 jam (atau kapan saja sesuai perintah).

Selain AI Agent, tersedia juga fitur Sound Sticker 1–60 detik, `toimg`/`tovid`, View Once (`rvo` & Auto-RVO grup), dan media downloader.

## Fitur Utama
- **WhatsApp AI Agent (`.shiro`)** — Ngobrol kontekstual dengan memori per user, bisa terima & kirim file/media (khusus DM untuk user biasa; DM & Grup untuk Owner).
- **Web Builder & Deploy** — Minta dibuatkan website dari chat, otomatis di-build di workspace terisolasi dan dipublish via tunnel (aktif maks 5 jam, bisa dimatikan manual kapan saja).
- **Zip / Unzip Aman** — Kirim atau ekstrak arsip `.zip` langsung lewat WhatsApp dengan filter folder otomatis (`node_modules`, `.venv`, `__pycache__`, `.git` dikecualikan).
- **Media & Utility** — Sound Sticker 1–60 detik, konversi stiker ke gambar/video, buka View Once, `tomp3`, `tovn`, serta downloader YouTube/IG/FB.

## File Terkunci
Beberapa file inti di repositori ini **sengaja dikunci** oleh pemilik repo (`dist-locked/`).  
Kode sumber bagian tersebut tidak disertakan dalam bentuk terbuka dan hanya bisa dijalankan dengan kunci yang dipegang pemilik. Tanpa kunci, bot tidak akan berjalan — jadi repo ini lebih ditujukan sebagai referensi bagian publiknya, bukan untuk langsung di-clone dan dipakai.

## Struktur Publik
- `index.js` — Entry point & handler command WhatsApp
- `config.js` — Pengaturan batas & durasi (tunnel, kuota user, ukuran zip)
- `loader.js` — Bootstrap modul inti saat startup
- `lib/env.js`, `lib/mediaTools.js`, `lib/soundSticker.cjs` — Utility environment & media
- `env.example` — Contoh konfigurasi environment
- `scripts/` — Helper build & rotasi kunci (khusus pemilik)

## Setup
```bash
cp env.example .env
npm install
node index.js
```

Isi variabel yang dibutuhkan di `.env` sesuai `env.example`.

## Lisensi
Lihat `LICENSE` — **All Rights Reserved**.
