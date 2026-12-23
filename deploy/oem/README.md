# FDBase OEM Hardware Appliance Image Builder (Debian 12 / Ubuntu 24.04 LTS)

This directory contains the turnkey **OEM Appliance Delivery Kit** (Delivery Mode 4) for building factory-flashed x86_64 / ARM64 mini-PC and edge-box system images (`.iso` / `.img`) powered by standard Debian 12 (Bookworm) or Ubuntu 24.04 LTS.

> **Architecture Red Line — Zero Electron-Embedded PG17**:
> - The **hardware appliance (server)** runs **native Linux PostgreSQL 17 + `pgvector`** and **native `fdbased`** (with Dual-UID isolation `10001`/`10002` and zero custom Linux kernel maintenance).
> - The companion **FDBase Desktop (Electron)** client is strictly a **thin security shell + optional local compute node** that auto-discovers the box over LAN mDNS (`_fdbase._tcp`)—it **NEVER embeds PostgreSQL 17 or `pgvector` inside the Electron installer**.

## Contents

- `cloud-init/user-data.yaml` — Standard `#cloud-config` provisioning profile that installs native PostgreSQL 17 + `pgvector`, optional Docker Engine, Avahi mDNS (`_fdbase._tcp`), Dual-UID users (`fdbased:10001`, `fdbase-agent:10002`), OEM appliance descriptor (`/etc/fdbase/appliance.json`), white-label template (`/etc/fdbase/oem-brand.json`), `fdbase-first-boot.service`, hardened `fdbased.service`, and socket-activated `fdbase-updater.socket`.
- `first-boot.sh` — One-shot first-power-on initializer (`/usr/local/sbin/fdbase-first-boot.sh`). Initializes `/var/lib/fdbase` via `fdbased --init-dirs` (with `cache/updates` locked to `0750 fdbased:fdbased`), generates a **per-device unique** 32-byte `/var/lib/fdbase/.master.key` (`chmod 0600`), injects `/var/lib/fdbase/brand.json` and `/etc/fdbase/appliance.json`, prints the LAN `/setup` URL + ANSI QR code, and writes `/etc/issue.d/fdbase.issue` for HDMI/serial consoles.

## Security Hygiene for Factory Golden Images

1. **Never bake `.master.key` or DB passwords into the golden image**: Each shipped hardware unit MUST execute `first-boot.sh` on initial boot to generate its own 32-byte `.master.key` (`0600`, `fdbased:fdbased`) and unique local PostgreSQL password.
2. **Dual-UID Isolation**: Control plane runs as `fdbased` (`10001`); agent subprocesses drop privileges to `fdbase-agent` (`10002`) and have zero read permission on `/var/lib/fdbase/.master.key` or `/etc/fdbase/fdbase.env`.
3. **Zero-FOUC Bilingual White-Labeling**: Replace `/etc/fdbase/oem-brand.json` with your OEM `brand.json` (conforming to `ARCHITECTURE.md §6.2`). `fdbased` injects `window.__FDBASE_BRAND__` directly into `index.html` at serve time with 0 ms flash.

## Building an OEM `.img` / `.iso` (Debian 12 / Ubuntu 24.04 LTS)

### Option A: Raw Disk Image (`.img`) via Cloud Image + `virt-customize` (Fastest for x86_64 & ARM64)

1. Cross-compile static Linux binaries and build Web OS assets:

```bash
# For amd64 (or GOARCH=arm64 for RK3588 / Raspberry Pi 5 / ARM64 mini-PCs)
VERSION="$(tr -d '[:space:]' < VERSION)"
GO_LDFLAGS="-s -w -X github.com/realchendahuang/fdbase/server/internal/config.Version=${VERSION}"
pnpm --dir web install && pnpm --dir web build
mkdir -p dist
(cd server && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="${GO_LDFLAGS}" -o ../dist/fdbased ./cmd/fdbased)
(cd server && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="${GO_LDFLAGS}" -o ../dist/fdbase ./cmd/fdbase)
(cd plugins && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="-s -w -X main.Version=${VERSION}" -o ../dist/fdbase-channel-plugin ./cmd/fdbase-channel-plugin)
```

2. Download a clean Debian 12 or Ubuntu 24.04 LTS cloud image and inject FDBase artifacts:

```bash
wget https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img -O fdbase-oem-amd64.img

virt-customize -a fdbase-oem-amd64.img \
  --copy-in dist/fdbased:/usr/local/bin/ \
  --copy-in dist/fdbase:/usr/local/bin/ \
  --copy-in dist/fdbase-channel-plugin:/usr/local/bin/ \
  --copy-in web/dist:/usr/share/fdbase/web \
  --copy-in deploy/oem/first-boot.sh:/usr/local/sbin/ \
  --run-command 'mv /usr/local/sbin/first-boot.sh /usr/local/sbin/fdbase-first-boot.sh && chmod 0755 /usr/local/bin/fdbased /usr/local/bin/fdbase /usr/local/bin/fdbase-channel-plugin /usr/local/sbin/fdbase-first-boot.sh' \
  --mkdir /var/lib/cloud/seed/nocloud \
  --copy-in deploy/oem/cloud-init/user-data.yaml:/var/lib/cloud/seed/nocloud/ \
  --run-command 'mv /var/lib/cloud/seed/nocloud/user-data.yaml /var/lib/cloud/seed/nocloud/user-data && printf "instance-id: fdbase-oem-01\nlocal-hostname: fdbase-appliance\n" > /var/lib/cloud/seed/nocloud/meta-data' \
  --run-command 'rm -f /var/lib/fdbase/.master.key /var/lib/fdbase/.first-boot-done'
```

3. Flash `fdbase-oem-amd64.img` to NVMe/eMMC (`dd` / BalenaEtcher / PXE). On first power-on, `cloud-init` provisions PG17 + `pgvector` and `fdbase-first-boot.service` displays the LAN QR code and `/setup` onboarding URL.

### Option B: Unattended Installer `.iso` (Ubuntu Autoinstall / Debian `live-build`)

1. Package `deploy/oem/cloud-init/user-data.yaml` as a NoCloud seed ISO (`cloud-localds seed.iso deploy/oem/cloud-init/user-data.yaml`) or embed it under `/nocloud/user-data` in a remastered Ubuntu 24.04 Live Server ISO.
2. Bake `fdbased`, `fdbase`, `/usr/share/fdbase/web`, `/usr/local/sbin/fdbase-first-boot.sh`, and your custom `/etc/fdbase/oem-brand.json` into the target rootfs via `late-commands` or `live-build` chroot hooks.
3. Verify FDBase compatibility before mass production:

```bash
fdbase-conformance host --url http://<appliance-ip>:8080 --min-extensions 8
```

## Dry-Run Self-Check (Safe on Dev Machines)

```bash
bash -n deploy/oem/first-boot.sh
./deploy/oem/first-boot.sh --dry-run
```
