# Nusantara Switcher

Satu jendela buat banyak akun Muse, dengan rasa Nusantara.

Nusantara Switcher adalah aplikasi desktop dan Android untuk membuka beberapa akun [muse.ai](https://muse.ai) dalam satu tempat. Tiap akun punya ruang loginnya sendiri, jadi kamu bisa berpindah akun tanpa keluar-masuk berulang kali dan tanpa mencampur sesi satu akun dengan akun lainnya.

Versi ini memakai tema gelap hijau-teal dengan aksen emas, ikon emblem **N bersayap emas**, dan antarmuka Bahasa Indonesia. Nama **Nusantara** adalah ciri khas proyek-proyek yang kami buat dan build bersama.

> **Penting:** Nusantara Switcher adalah aplikasi pihak ketiga. Aplikasi ini bukan produk resmi Meta dan tidak berafiliasi dengan Meta.

## Fitur utama

- **Banyak akun Muse dalam satu aplikasi** — tambah akun, beri nama, lalu login satu per satu. Sesi tiap akun terpisah.
- **Pindah akun cepat** — tidak perlu logout hanya untuk membuka akun lain.
- **VPN per akun di Windows** — tiap akun bisa memakai jalur dan negara sendiri, tidak pernah berlaku global untuk seluruh laptop.
  - **Psiphon:** Otomatis, Amerika, Jepang, Singapura, Belanda, Jerman, Inggris, Kanada, Belgia, Australia, dan Prancis.
  - **Proton:** Amerika, Kanada, Jepang, Belanda, Singapura, Swiss, Meksiko, Norwegia, Rumania, dan Polandia, memakai file konfigurasi WireGuard milik pengguna sendiri.
- **Tema Nusantara** — gelap hijau-teal, aksen emas, dan ikon gold premium.
- **Bahasa Indonesia** — label, tombol, status, dan pemberitahuan utama sudah diterjemahkan.
- **Versi Android** — tema, nama, ikon gold, dan Bahasa Indonesia yang sama. VPN per akun tidak tersedia di Android karena WebView Android tidak menyediakan proxy terpisah untuk tiap akun tanpa VPN global.
- **Fitur bawaan proyek asal** — antara lain pemantauan kuota, grup chat antar-akun, Skill/plugin, serta impor dan ekspor cadangan, sejauh fitur tersebut tersedia pada platform yang dipakai.

## Cara pakai singkat

### Windows

1. Unduh artifact `nusantara-switcher-windows-x64` dari GitHub Actions, ekstrak ZIP-nya, lalu jalankan installer `.exe` di dalamnya.
2. Bila Windows SmartScreen memberi peringatan, pilih **More info → Run anyway**. Peringatan ini muncul karena installer belum ditandatangani secara digital.
3. Tambahkan akun dari dalam aplikasi, lalu login ke tiap akun Muse satu per satu.
4. Untuk memakai VPN, buka menu **🌐 VPN** pada kartu akun, lalu pilih **Psiphon** atau **Proton** beserta negaranya. Pilihan ini hanya berlaku untuk akun tersebut.

#### Memakai Proton di Windows

Proton membutuhkan file konfigurasi WireGuard dari akun Proton milikmu sendiri. Tidak ada konfigurasi atau kunci pribadi siapa pun yang ditanam ke aplikasi maupun installer.

Taruh file konfigurasi ke folder berikut:

```text
%APPDATA%\MuseSwitcher\proton\
```

Gunakan nama file sesuai negara, misalnya:

```text
proton-us.conf
proton-ca.conf
proton-jp.conf
proton-nl.conf
proton-sg.conf
proton-ch.conf
proton-mx.conf
proton-no.conf
proton-ro.conf
proton-pl.conf
```

Folder tersebut dibuat otomatis saat Proton pertama kali dipilih. Setelah file disalin, pilih negara Proton yang sama dari menu VPN akun.

### Android

1. Unduh artifact `nusantara-switcher-android` dari GitHub Actions dan ekstrak ZIP-nya.
2. Pasang file `NusantaraSwitcher-1.7.5.apk`. Android mungkin meminta izin memasang aplikasi dari sumber tersebut.
3. Tambahkan akun, lalu login satu per satu.

APK hasil build otomatis dapat memakai tanda tangan debug. Karena itu, memasang build berikutnya kadang mengharuskan aplikasi lama dihapus dulu. Ekspor cadangan sebelum menghapus aplikasi bila kamu ingin mempertahankan data login yang bisa dipindahkan.

## Cara build

### Build lewat GitHub Actions

Cara paling mudah adalah memakai workflow yang sudah tersedia di repo ini:

- **Windows:** buka tab **Actions → Build Windows Client → Run workflow**. Setelah selesai, unduh artifact `nusantara-switcher-windows-x64`.
- **Android:** buka tab **Actions → Build Android APK (Nusantara Switcher) → Run workflow**. Setelah selesai, unduh artifact `nusantara-switcher-android`.

### Build Windows di komputer sendiri

Siapkan Node.js 20 dan Rust stable, lalu jalankan:

```bash
npm ci
npm run build:ui
npm run build:mobile
cd windows
npx --yes @tauri-apps/cli@2 build --bundles nsis
```

Installer hasil build berada di:

```text
windows/src-tauri/target/release/bundle/nsis/
```

Penjelasan build dan VPN yang lebih rinci ada di [`PANDUAN-BUILD.md`](./PANDUAN-BUILD.md).

## Catatan keamanan

Baca bagian ini sebelum memakai aplikasi untuk akun penting:

- **Aplikasi ini memegang sesi login akunmu.** Cookie dan data sesi tersimpan di perangkat agar tiap akun tetap login. Perlakukan folder data aplikasi seperti kata sandi.
- **Jangan bagikan file ekspor cookie atau cadangan.** Siapa pun yang memperoleh file tersebut berpotensi memakai sesi akunmu.
- **Jangan unggah konfigurasi Proton ke GitHub.** File `.conf` berisi kunci pribadi. Simpan hanya di perangkatmu dan jangan kirim ke orang lain.
- **Installer Windows belum ditandatangani.** SmartScreen dapat menampilkan peringatan. Unduh hanya dari repo yang kamu percaya, atau build sendiri dari source.
- **Memakai banyak akun tetap tunduk pada aturan layanan Muse.** Aplikasi ini tidak menjamin penggunaan multi-akun diperbolehkan untuk semua keperluan. Risiko pembatasan akun ditanggung pengguna.
- **VPN bukan jaminan anonimitas.** Psiphon gratis bisa lambat dan negara tertentu kadang tidak tersedia. Proton bergantung pada konfigurasi dan layanan akun Proton milikmu.
- **VPN Windows bersifat per akun.** Bila tunnel belum siap atau konfigurasi Proton belum ada, akun diarahkan ke port lokal agar tidak diam-diam memakai koneksi langsung. Akun lain dan aplikasi lain tidak ikut berubah.
- **Periksa source sebelum build atau membagikan ulang.** Karena aplikasi pihak ketiga menangani login, transparansi source dan build sendiri adalah pilihan paling aman.

## Kredit & Lisensi

Nusantara Switcher adalah hasil kustomisasi dari proyek open-source **muse-switcher**. Kode asal bukan buatan kami; kami mengubah branding, tema, bahasa, ikon, dan menambahkan jalur VPN per akun pada versi Windows.

Kredit untuk proyek asal:

- [fallahibagaskara/muse-switcher](https://github.com/fallahibagaskara/muse-switcher) — repo asal yang menjadi dasar versi ini.
- [lucaisgrowing/muse-switcher](https://github.com/lucaisgrowing/muse-switcher) — proyek hulu yang disebut sebagai asal fork tersebut.

Proyek ini menggunakan **Lisensi MIT**. Pemberitahuan hak cipta dan teks lisensi lengkap tetap dipertahankan di file [`LICENSE`](./LICENSE); jangan hapus file tersebut saat menyalin, mengubah, atau membagikan ulang proyek ini.

Komponen VPN pihak ketiga yang diunduh saat build Windows mengikuti lisensinya masing-masing, termasuk Psiphon Tunnel Core dan wireproxy.
