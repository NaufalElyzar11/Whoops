# WHOOPS! Photobooth & Admin Studio

Aplikasi web photobooth untuk **WHOOPS! Photobooth Studio** (`@artisticwaves.ra`). Terdiri dari tiga tampilan dalam satu aplikasi:

- **Mode Booth (`/`)**: Dipakai di iPad/tablet di dalam booth untuk pilih frame, ambil foto, edit slot, preview 4R, pilih paket/voucher, lalu kirim pesanan ke antrean kasir.
- **Mode Kasir & Admin (`/?admin=1`)**: Dipakai di laptop/tablet meja penjaga untuk verifikasi pembayaran, memantau antrean doodle & cetak 4R, membuka QR unduh pelanggan, mengelola harga/paket/voucher/frame, serta melihat rekap omzet harian dan export CSV.
- **Halaman Unduh Pelanggan (`/?download=<orderId>`)**: Halaman fallback saat pelanggan memindai QR pesanan.

## Menjalankan Secara Lokal

Prasyarat: Node.js 18+ (atau Bun).

```bash
npm install
npm run dev
```

Perintah lain:

```bash
npm run lint   # Cek tipe TypeScript (tsc --noEmit)
npm run build  # Build produksi ke folder dist/
npm run preview
```

## Konfigurasi Firebase & Google Drive

1. **Firebase**: Konfigurasi default dibaca dari `firebase-applet-config.json` dan dapat ditimpa lewat variabel lingkungan `VITE_FIREBASE_*` (lihat `.env.example`).
2. **Firestore Security Rules**: Simpan dan deploy `firestore.rules` di Firebase Console agar aturan akses admin dan pesanan aktif.
3. **Google Drive Uploader (Apps Script)**:
   - Pasang `google-apps-script/Code.gs` di `https://script.google.com` memakai akun Google Drive studio, lalu deploy sebagai Web App (`Execute as: Me`, `Who has access: Anyone`).
   - Tempel URL Web App (dan opsional Root Folder ID) di tab **Harga, Paket & Voucher** pada Admin Dashboard.
   - Folder hasil pelanggan di Drive disetel *Anyone with the link can view* agar pelanggan bisa langsung mengunduh lewat QR tanpa login. Pastikan klien memahami bahwa foto di tautan tersebut dapat dilihat oleh siapa pun yang memegang link QR-nya.

## Alur Foto & Google Drive (versi perbaikan Desember 2026)

1. **Booth (iPad)** hanya mengirim pesanan + file HD ke Firestore, lalu menulis penanda `upload_done` setelah SEMUA file HD masuk. Booth tidak lagi upload ke Google Drive (dulu menyebabkan file lama menimpa file baru dan file dobel).
2. **Kasir/Admin** otomatis mengupload ke Google Drive begitu tanda **"Foto HD lengkap"** muncul (bahkan sebelum pembayaran diverifikasi), satu pesanan per waktu. Kunci di Firestore mencegah dua perangkat kasir mengupload pesanan yang sama.
3. **Verifikasi** baru bisa dilakukan setelah foto HD lengkap. (Verifikasi mengunci penulisan dari booth, jadi kalau diverifikasi terlalu cepat, sisa foto HD tidak akan pernah sampai.)
4. **Pengaman resolusi:** file apa pun yang lebih kecil dari 1100x1600 px DITOLAK sebelum diupload ke Drive, dipakai sebagai dasar doodle, atau diunduh untuk dicetak. Thumbnail preview (260 px) tidak akan pernah lagi masuk ke Drive/cetakan.
5. **Doodle** hanya bisa dibuat di atas file HD. Kalau file HD belum bisa dimuat, Studio Doodle menampilkan tombol **Coba Muat Lagi** (bukan diam-diam memakai preview).
6. Pesanan **doodle + cetak** tidak bisa dicetak sebelum doodle selesai.
7. Pesanan yang **ditolak** otomatis dibuang foldernya ke Sampah Google Drive (butuh `Code.gs` v3).
8. Antrean kasir/doodle/cetak tidak lagi "hilang" saat pesanan lebih dari 25: semua pesanan yang masih perlu dikerjakan selalu tampil.
9. Booth tidak bisa mulai sesi sebelum terhubung ke server kasir (tombol **MENGHUBUNGKAN... / BELUM TERHUBUNG**). Perangkat yang pernah dipakai mode demo tidak lagi terjebak di "Mode Demo Lokal".

## Langkah Deploy Setelah Perbaikan

1. Commit & push ke branch `main` (GitHub Actions otomatis build & deploy ke GitHub Pages).
2. **Perbarui Google Apps Script ke v3:** buka project Apps Script -> ganti seluruh isi `Code.gs` dengan file `google-apps-script/Code.gs` terbaru (salin lagi nilai `SCRIPT_SECRET` / `DEFAULT_ROOT_FOLDER_ID` jika sebelumnya diisi) -> **Deploy -> Manage deployments -> ikon pensil -> Version: New version -> Deploy**. URL `/exec` tetap sama.
3. Di Admin Dashboard tekan **Tes Koneksi Google Drive** dan pastikan pesannya menyebut `script v3.0.0`.
4. `firestore.rules` **tidak perlu** diubah.
5. Di iPad booth dan laptop kasir: buka ulang halaman (hard refresh) supaya versi baru termuat.

## Fitur Stiker (Desember 2026)

- **Booth:** di langkah *Edit & Susun Foto* ada bagian **3. Tambah Stiker**. Pelanggan mengetuk stiker untuk menempelkannya di frame (tanpa batas jumlah), menyeret stiker untuk mengatur posisi, menarik bulatan di pojok kanan bawah untuk ubah ukuran & putar, atau memakai slider Ukuran/Putar. Stiker ikut tercetak di file 4R (1205 x 1795 px) karena digambar langsung ke hasil akhir.
- **Admin:** tab **Stiker** untuk tambah (bisa banyak file sekaligus), edit nama/kategori/urutan/gambar, aktif/nonaktifkan, dan hapus stiker. Tombol **Tambah Stiker Bawaan** menambahkan 10 stiker contoh bergaya WHOOPS!.
- Gambar stiker otomatis dirapikan (pinggiran transparan dipotong) dan diperkecil maks. 600 px agar ringan dimuat iPad.
- Stiker disimpan sebagai dokumen bertanda khusus di koleksi `frames` (`bg = "STICKER"`, `category = "STIKER:<kategori>"`), sehingga **`firestore.rules` tidak perlu diubah**.
- **Penting:** deploy versi ini dan hard refresh semua iPad booth SEBELUM menambah stiker pertama. Booth versi lama belum mengenali stiker dan akan menampilkannya sebagai frame.

## Checklist Uji Coba Sebelum Buka Event

1. **Uji satu pesanan biasa (PHOTO ONLY):** foto -> kirim ke kasir. Di kasir tunggu tanda hijau **Foto HD lengkap** dan chip **GDrive** muncul -> Verifikasi -> scan QR dengan HP -> pastikan file `...-4R-300DPI.jpg` di Drive berukuran **1205 x 1795 px** dan semua `Pose-xx.jpg` ada, tidak ada file dobel.
2. **Uji pesanan DOODLE:** verifikasi -> Doodle Queue -> Studio Doodle -> gambar -> Simpan. Pastikan file `...-DOODLE-4R-300DPI.jpg` (1205 x 1795 px) muncul di folder Drive yang SAMA.
3. **Uji DOODLE + CETAK:** tombol cetak harus terkunci ("Tunggu Doodle") sampai doodle disimpan.
4. **Uji Wi-Fi putus di booth:** matikan Wi-Fi saat **SELESAI & KIRIM KE KASIR** -> muncul pesan galat, foto tetap aman. Nyalakan lagi -> **COBA KIRIM ULANG KE KASIR** -> pesanan muncul di kasir dan tanda **Foto HD lengkap** muncul.
5. **Uji tolak pesanan:** tolak satu pesanan uji -> folder Drive-nya pindah ke Sampah.
6. **Konfirmasi Console Firebase & Apps Script:** kuota Firestore (Spark/Blaze), email admin di `firestore.rules` / koleksi `admins`, dan deployment `Code.gs` v3 sudah aktif.
7. Setelah event selesai dan semua sudah dicetak, tekan **Bersihkan Cache Cloud** agar kuota Firestore tidak penuh.

### Catatan Skala Usaha

- Penjaga kasir tetap perlu mencocokkan nominal tagihan dengan paket yang dipilih (dashboard memberi penanda jika nominal di bawah harga paket tanpa voucher).
- Jika berkembang menjadi usaha permanen atau multi-booth, aktifkan Firebase App Check, pindahkan validasi harga/voucher ke backend (Cloud Functions), dan terapkan `SCRIPT_SECRET` pada Apps Script.
