# Proxmox Dashboard

Dashboard web sederhana berbasis Node.js + Express untuk memonitor dan mengelola VM Proxmox.

Fitur utama:
- List cluster, node, dan VM.
- Aksi VM: start, stop, reboot, detail.
- Hapus VM dengan konfirmasi nama VM.
- Create VM dari halaman web (pilih node, storage, bridge, optional ISO).
- Generate info SSH (username/password/host) dan deteksi IP via QEMU Guest Agent.
- Support single cluster atau multi cluster.

## Stack

- Node.js
- Express
- Axios
- dotenv

## Persiapan

Pastikan sudah ada:
- Node.js 18+
- Akses API Proxmox via API Token

Install dependency:

```bash
npm install
```

## Konfigurasi Environment

Buat file `.env` di root project. Pilih salah satu pola konfigurasi berikut.

### Opsi A - Multi Cluster (JSON)

```env
PROXMOX_CLUSTERS=[{"id":"dc1","url":"https://10.10.10.11:8006","tokenId":"root@pam!api","tokenSecret":"your-secret"},{"id":"dc2","url":"https://10.10.10.12:8006","tokenId":"root@pam!api","tokenSecret":"your-secret"}]
PORT=3000
DEFAULT_VM_SSH_PORT=22
```

### Opsi B - Multi Cluster (Per Host ID)

```env
PROXMOX_HOSTS=dc1,dc2

PROXMOX_DC1_URL=https://10.10.10.11:8006
PROXMOX_DC1_TOKEN_ID=root@pam!api
PROXMOX_DC1_TOKEN_SECRET=your-secret

PROXMOX_DC2_URL=https://10.10.10.12:8006
PROXMOX_DC2_TOKEN_ID=root@pam!api
PROXMOX_DC2_TOKEN_SECRET=your-secret

PORT=3000
DEFAULT_VM_SSH_PORT=22
```

Catatan: nama host pada `PROXMOX_HOSTS` otomatis dinormalisasi ke format env uppercase.
Contoh `lab-a` akan dibaca sebagai prefix `PROXMOX_LAB_A_*`.

### Opsi C - Single Cluster

```env
PROXMOX_URL=https://10.10.10.11:8006
PROXMOX_TOKEN_ID=root@pam!api
PROXMOX_TOKEN_SECRET=your-secret
PROXMOX_DEFAULT_CLUSTER=default

PORT=3000
DEFAULT_VM_SSH_PORT=22
```

## Menjalankan Aplikasi

Development mode:

```bash
npm run dev
```

Production mode:

```bash
npm start
```

Aplikasi berjalan di:
- `http://localhost:3000` (atau sesuai `PORT`)

Halaman:
- Dashboard: `/`
- Create VM: `/create-vm`

## Ringkasan Endpoint API

- `GET /clusters`
  - Ambil daftar cluster yang aktif.

- `GET /nodes?cluster=<id>`
  - List node. Jika `cluster` tidak diisi dan cluster lebih dari satu, akan return gabungan semua cluster.

- `GET /vms?cluster=<id>`
  - List VM dari node-node cluster.

- `GET /vm/:node/:vmid?cluster=<id>`
  - Detail status VM.

- `GET /vm/create/resources?cluster=<id>&node=<nodeName>`
  - Resource untuk halaman create VM.
  - Tanpa `node`: return daftar node saja.
  - Dengan `node`: return node + storage + bridge + iso.

- `POST /vm/create`
  - Buat VM baru.
  - Body JSON minimal:

```json
{
  "cluster": "dc1",
  "node": "pve1",
  "name": "web-prod-01",
  "sshUser": "root",
  "cores": 2,
  "memory": 2048,
  "diskSizeGb": 32,
  "storage": "local-lvm",
  "bridge": "vmbr0",
  "onboot": true,
  "iso": "local:iso/debian-12.iso"
}
```

- `GET /vm/:node/:vmid/ssh-info?cluster=<id>&username=<user>`
  - Ambil/generate info SSH VM dari cache memory + guest agent.

- `POST /status/start`
- `POST /status/stop`
- `POST /status/reboot`
  - Body JSON:

```json
{
  "cluster": "dc1",
  "node": "pve1",
  "vmid": 101
}
```

- `POST /vm/delete`
  - Hapus VM dengan validasi nama.
  - Body JSON:

```json
{
  "cluster": "dc1",
  "node": "pve1",
  "vmid": 101,
  "confirmName": "web-prod-01"
}
```

## Catatan Penting

- Saat ini HTTPS agent diset `rejectUnauthorized: false` di client API Proxmox.
  - Aman untuk lab/internal, tapi untuk produksi sebaiknya pakai sertifikat valid.
- Password SSH yang digenerate disimpan di memory (Map) pada proses Node.js.
  - Data akan hilang saat server restart.
- Deteksi IP VM bergantung pada QEMU Guest Agent.
  - Jika agent belum aktif, field IP bisa kosong.

## Troubleshooting Singkat

- `Konfigurasi Proxmox tidak ditemukan`
  - Pastikan salah satu pola env (Opsi A/B/C) terisi lengkap.

- `Cluster <id> tidak ditemukan`
  - Nilai `cluster` di request tidak cocok dengan id cluster pada env.

- `IP belum tersedia`
  - Nyalakan VM, cek network guest OS, dan pastikan QEMU Guest Agent terpasang + aktif.

- `Password belum bisa diterapkan ke guest OS`
  - Biasanya OS belum siap/guest agent belum aktif saat request dilakukan.

## Lisensi

ISC
