# Nusantara Switcher — Panduan Build Windows

Kustomisasi dari Muse Switcher (github.com/fallahibagaskara/muse-switcher, lisensi MIT,
atribusi penulis asli tetap di LICENSE). Yang diubah hanya tampilan/branding:
tema gelap elegan emas/teal Nusantara (bawaan gelap), nama Nusantara Switcher,
label utama Bahasa Indonesia. Logika login/cookie/keamanan tidak diubah.

## Cara build installer Windows (satu klik, tanpa PC Windows)
1. Buat repo GitHub baru (boleh privat), unggah seluruh folder ini ke repo itu.
2. Buka tab Actions -> "Build Windows Client" -> Run workflow.
3. Tunggu selesai, unduh artifact "nusantara-switcher-windows-x64" — isinya
   Nusantara-Switcher-1.7.5-Windows-x64-setup.exe + checksum.

## Cara build di PC Windows sendiri
Butuh Node.js 20 + Rust stable. Lalu:
  npm ci
  npm run build:ui
  npm run build:mobile
  cd windows
  npx --yes @tauri-apps/cli@2 build --bundles nsis
Installer muncul di windows/src-tauri/target/release/bundle/nsis/.

Catatan: installer belum ditandatangani, Windows SmartScreen mungkin memperingatkan
(More info -> Run anyway). Aplikasi pihak ketiga memegang login akun Muse;
jangan bagikan file ekspor cookie ke siapa pun.

## VPN per akun (Psiphon)

Tiap akun punya tombol **🌐 VPN** di kartunya: Mati / Otomatis / Amerika /
Jepang / Singapura / Belanda / Jerman / Inggris / Canada / Belgia / Australia /
Prancis. VPN dipilih **per akun, tidak pernah global** — akun lain dan aplikasi
lain di laptop tidak ikut berubah, antar akun bisa beda negara bersamaan.

Cara kerja: akun yang VPN-nya nyala menjalankan mesin Psiphon sendiri
(`psiphon-tunnel-core.exe`, resmi Psiphon-Labs, lisensi GPLv3, diunduh workflow
build dari repo resmi psiphon-tunnel-core-binaries) dengan port SOCKS lokal
khusus akun itu; webview akun tersebut diarahkan ke proxy lokal itu. Tidak ada
kunci/config pribadi siapa pun yang ditanam. Psiphon gratis tapi bisa lambat;
negara tertentu kadang tidak tersedia di server Psiphon saat itu — pilihan
Otomatis biasanya paling cepat tersambung. Bila tunnel belum siap, akun tetap
diarahkan ke port lokal (tidak bocor memakai koneksi langsung).
