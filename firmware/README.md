# Cunea Slim-Thingino Firmware

A clean, reproducible **Buildroot External Tree & Rootfs Overlay** pinned to upstream [`themactep/thingino-firmware`](https://github.com/themactep/thingino-firmware) commit `e76c6dc`.

## Why a Pinned External Overlay Beats a Full Fork

Maintaining a full repository fork of an embedded Buildroot distribution creates heavy merge conflicts across hundreds of board defconfigs and kernel patches. **Cunea Slim-Thingino** keeps all Cunea customizations isolated inside `firmware/`:

- **1-line upstream rebases:** Bump `UPSTREAM_COMMIT` in [`UPSTREAM_PIN`](UPSTREAM_PIN), run `make verify-overlay`, and rebuild.
- **Reproducible images:** Deterministic `SOURCE_DATE_EPOCH`, Ubuntu 24.04 Buildroot container, and pinned upstream commit + submodules.
- **Immutable privacy defaults:** Everything lives in the read-only SquashFS rootfs (`BR2_ROOTFS_OVERLAY`), so 2-second button pairing, zero-watermark OSD, `_cunea-eye._tcp` mDNS, `cunea-p2p`, and WebUI security hardening survive factory resets (`firstboot -f`).
- **Zero cloud bloat:** Strips third-party notification bots, MQTT/Home Assistant auto-update checks, VPN daemons, unsigned OTA self-updaters, and CDN dependencies while keeping Raptor RTSP/RTSPS/WebRTC, two-way audio, IR-cut night vision, and Privacy Mode intact.

---

## Quick Start

### Option 1: Convert an Existing Thingino Camera (10 Seconds)

Already running stock Thingino on a Wyze Cam v4? Apply all Cunea Slim-Thingino defaults over SSH without reflashing:

```sh
firmware/scripts/convert-camera.sh camera.local
```

This atomically installs `/var/www/x/cunea-pair.cgi`, `/var/www/x/cunea-ota.cgi`, `/usr/sbin/cunea-pair-button`, `/etc/init.d/S96cunea-p2p`, `/etc/init.d/S97cunea-firstboot`, and `/etc/mdns.d/cunea-eye.service`, wires the 2-second SETUP button hold (backing up `/etc/thingino-button.conf` once), patches `/var/www/x/session.sh` against cookie path traversal, hides all Thingino OSD watermarks via `raptorctl`, and persists `/etc/raptor.conf`.

### Option 2: Build a Full Reproducible Slim-Thingino Image

Build a complete flashable `.bin` image from pinned upstream commit `e76c6dc` inside Docker:

```sh
cd firmware
make BOARD=wyze_cam4_t41nq_os04d10_atbm6062s docker-build
```

Output image: `firmware/out/cunea-slim-<BOARD>.bin` (ready for SD installer flashing).

To pre-configure hostname or Wi-Fi before first boot, generate a validated SD card env file:

```sh
firmware/scripts/make-firstboot-env.sh --hostname nursery-cam --ssid example-ssid --out /Volumes/SD/cunea-firstboot.env
```

`S97cunea-firstboot` parses it without `source`/`eval`, applies settings, and shreds the file from the SD card on first boot.

---

## Supported Boards

| Board Profile | Camera | SoC | Image Sensor | Wi-Fi | Flash |
|---|---|---|---|---|---|
| `wyze_cam4_t41nq_os04d10_atbm6062s` | Wyze Cam v4 (Rev A / OS04D10) | Ingenic T41NQ | OmniVision OS04D10 | AltoBeam ATBM6062S | 16 MiB NOR |
| `wyze_cam4_t41nq_gc4653_atbm6062s` | Wyze Cam v4 (GC4653) | Ingenic T41NQ | GalaxyCore GC4653 | AltoBeam ATBM6062S | 16 MiB NOR |

---

## What Is Baked In By Default

- **2-Second Physical Button Pairing (`/x/cunea-pair.cgi`):** Hold SETUP for 2 seconds to open a single-use, atomic 30-second claim window. Accepts strictly validated RFC1918/link-local IPv4 and IPv6 LAN (`FE80/10`, `FC00/7`) clients only; mints a `0600` 64-hex API key. Preserves upstream 5s Wi-Fi reset and 20s factory reset holds.
- **1-Click In-App Authenticated OTA Updates (`/x/cunea-ota.cgi`):** Requires both private LAN source (`FE80/10`, `FC00/7`, RFC1918/link-local) and the camera's `X-API-Key` matching `/etc/thingino-api.key`. Supports `GET /x/cunea-ota.cgi?info=1` for hardware/version discovery and `POST /x/cunea-ota.cgi?sha256=<64hex>&board=<board>` for strict hardware-board matching (`409` on mismatch), size-bounded staging, exact SHA-256 verification before flashing, and clean local flash execution (`202 Accepted`) via `sysupgrade -x`, `mtd_write`, or BusyBox `flashcp` from tmpfs — with zero outbound auto-update checks.
- **Zero-Watermark OSD:** `post-build.sh` and `S97cunea-firstboot` hide `logo`, `camera`, `uptime`, and `timestamp` OSD elements while keeping Raptor's ROD renderer enabled so **Privacy Mode** continues to work.
- **Local Discovery (`_cunea-eye._tcp`):** Advertised automatically via `/etc/mdns.d/cunea-eye.service` alongside `_thingino._tcp` and RTSP/RTSPS.
- **Optional Camera-Direct P2P (`S96cunea-p2p`):** Disabled by default (`lan-only` / zero outbound traffic) until explicitly enabled via `/etc/cunea-p2p.conf`.
- **Silent Nursery Boot:** Startup chime disabled (`# BR2_PACKAGE_THINGINO_SOUNDS_STARTUP is not set`); pairing chimes kept.

---

## Security Hardening Checklist

Every item addresses findings from our security audit of upstream `themactep/thingino-firmware`:

- [x] **WebUI session cookie path-traversal fix:** `post-build.sh` and `convert-camera.sh` enforce strict 32-character lowercase hex validation (`cunea_valid_session_id`) in `/var/www/x/session.sh` before reading or deleting session files.
- [x] **Zero-CDN Paranoid WebUI:** `BR2_PACKAGE_THINGINO_WEBUI_PARANOID=y` bundles all UI assets locally with zero outbound browser fetches to external CDNs or font hosts.
- [x] **Unsigned OTA self-updater removed:** `# BR2_PACKAGE_THINGINO_SYSUPGRADE is not set` removes auto-updating `sysupgrade` fetches from `master`.
- [x] **Third-party cloud & bot bloat stripped:** Disables `thingino-ha`, `thingino-mosquitto`, `thingino-esphome`, `telegrambot`, `send2xmpp`, `subzeroclaw`, `thingino-prusa-connect`, `thingino-provision`, `thingino-snmpd`, `thingino-isp-inspector`, `thingino-diag`, Raptor `WEBTORRENT`/`RSP`/`RSR`, and VPN clients (`BR2_PACKAGE_THINGINO_VPN_NONE=y`), and removes transitive `send2*`/`tell` outbound helpers in `post-build.sh`.
- [x] **Safe first-boot provisioning:** `S97cunea-firstboot` uses a strict line-by-line parser (zero `source`/`eval`), validates hostnames and URLs, and overwrites + deletes `cunea-firstboot.env` after applying.
- [x] **Strict file permissions:** API key `/etc/thingino-api.key` enforced `0600`; CGI/init scripts enforced `0755`; Dropbear runs without mDNS SSH advertisement (`# BR2_PACKAGE_MDNSD_SSH_SERVICE is not set`).
