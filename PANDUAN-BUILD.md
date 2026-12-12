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

## VPN per akun (Psiphon + Proton)

Tiap akun punya tombol **🌐 VPN** di kartunya, isinya: **Mati**, grup
**Psiphon** (Otomatis / Amerika / Jepang / Singapura / Belanda / Jerman /
Inggris / Kanada / Belgia / Australia / Prancis), dan grup **Proton**
(Amerika / Kanada / Jepang / Belanda / Singapura / Swiss / Meksiko /
Norwegia / Rumania / Polandia). VPN dipilih **per akun, tidak pernah
global** — akun lain dan aplikasi lain di laptop tidak ikut berubah, antar
akun bisa beda negara/jalur bersamaan.

Cara kerja Psiphon: akun yang VPN-nya nyala menjalankan mesin Psiphon
sendiri (`psiphon-tunnel-core.exe`, resmi Psiphon-Labs, lisensi GPLv3,
diunduh workflow build dari repo resmi psiphon-tunnel-core-binaries) dengan
port SOCKS lokal khusus akun itu; webview akun tersebut diarahkan ke proxy
lokal itu. Psiphon gratis tapi bisa lambat; negara tertentu kadang tidak
tersedia di server Psiphon saat itu — pilihan Otomatis biasanya paling cepat
tersambung.

Cara kerja Proton: akun menjalankan `wireproxy.exe` sendiri (resmi
windtf/wireproxy, lisensi ISC, diunduh workflow build dari rilis resminya)
dengan config WireGuard **milik pengguna sendiri**. Tidak ada config/kunci
pribadi siapa pun yang ditanam di aplikasi/installer. Taruh file config
Proton-mu di folder data aplikasi:

    %APPDATA%\MuseSwitcher\proton\

dengan nama `proton-us.conf`, `proton-ca.conf`, `proton-jp.conf`,
`proton-nl.conf`, `proton-sg.conf`, `proton-ch.conf`, `proton-mx.conf`,
`proton-no.conf`, `proton-ro.conf`, `proton-pl.conf` (sesuai negara).
Folder itu dibuat otomatis beserta `BACA-DULU.txt` saat Proton pertama kali
dipilih; config di samping file aplikasi juga dikenali sebagai cadangan.
File config berisi kunci pribadi — jangan bagikan ke siapa pun, dan jangan
unggah ke repo. Kalau config negara yang dipilih belum ada, aplikasi
menampilkan pemberitahuan Bahasa Indonesia berisi folder tujuannya.

Bila tunnel belum siap/config belum ada, akun tetap diarahkan ke port lokal
(fail-closed: tidak bocor memakai koneksi langsung).
