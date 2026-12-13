# TV Bridge — module TizenBrew

Kendali YouTube TV dari LAN (STB/PC) **tanpa Cast dan tanpa Lounge API**.
Module ini menempel ke `https://www.youtube.com/tv`, membaca player di dalam
halaman, dan menerima perintah lewat HTTP biasa dari jaringan lokal.

## Cara kerja

```
STB  ──HTTP──>  service.js  (Node, port 8092, di dalam TizenBrew)
                     │  antrean perintah + status terakhir
                     ▼
                bridge.js   (di-inject ke halaman YouTube TV)
                     │  location.hash = "#/watch?v=<id>"
                     ▼
                player YouTube TV (getVideoData / getPlayerStateObject)
```

Tidak ada Cast, tidak ada MDX, tidak ada Lounge. Perintah dikirim sebagai
HTTP GET biasa; halaman mengambilnya dengan polling 1 detik.

## Endpoint

| Permintaan | Arti |
|---|---|
| `GET /cmd?play=<videoId>` | putar video (11 karakter ID YouTube) |
| `GET /cmd?search=<query>` | buka hasil pencarian di YouTube TV |
| `GET /cmd?pause=1` | pause |
| `GET /cmd?resume=1` | lanjutkan |
| `GET /cmd?seek=<detik>` | lompat ke detik tertentu |
| `GET /status` | video id, pause, posisi, kesehatan bridge |
| `GET /diag` | log + counter (untuk debugging) |

Contoh:

```bash
curl "http://192.168.1.6:8092/cmd?play=Xt0pDDsdbzw"
curl "http://192.168.1.6:8092/status"
```

## Pemasangan

1. Tambahkan module di TizenBrew: **Module Manager → Add GitHub module →
   `xcoders301-dot/tvbridge`**.
2. Buka module **TV Bridge** dari halaman utama TizenBrew (bukan dari Module
   Manager — di sana klik berarti hapus).
3. `curl http://<ip-tv>:8092/status` harus menjawab.

## Batasan

- Butuh TizenBrew berjalan (service hanya hidup selama app TizenBrew aktif).
- Module ini memakai `https://www.youtube.com/tv` polos. Kalau ingin
  TizenTube (adblock) sekaligus, module perlu digabung — lihat catatan di
  repo induk.
- Status hanya seakurat API internal player YouTube TV (`getVideoData`),
  yang tidak dijamin stabil antar versi app.

Lisensi: MIT.
