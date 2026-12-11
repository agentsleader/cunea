# Thingino Camera-Direct P2P Add-On

Optional OG-Wyze-style on-camera P2P and blind-relay bridge for Thingino cameras (such as Wyze Cam v4 on Ingenic T41).

## Standalone Camera vs. Home Node

- **Camera-Direct Mode (Zero PC needed):** Streams live H.264 video directly from the camera on your LAN or remotely through a blind E2EE signaling relay (`wss://...`) with **zero cloud video storage**. Ideal when you want simple live view from web or mobile without leaving a computer running.
- **Paired with a Cunea Home Node (Optional Upgrade):** Keep the same camera and pair it with a local Cunea Home Node whenever you want local VLM sleep-position & safe-sleep AI, 30-second rolling event ring buffer clips, contactless breathing estimation, and sleep coach summaries.

## MIPS32le / Ingenic T41 RAM Budget

Wyze Cam v4 (Ingenic T41) typically ships with **128 MB RAM**, of which Thingino Linux + `prudynt` RTSP streaming use ~60–75 MB.

- A static **MIPS32le `go2rtc`** binary installed at `/usr/sbin/go2rtc` uses **~12–18 MB RSS** during active WebRTC H.264 passthrough from `rtsp://127.0.0.1:554/ch0` (no transcoding).
- Limit concurrent direct camera viewers to **1–2 WebRTC sessions** and avoid software transcoding/MJPEG on-camera to stay safely within the T41 RAM budget.
- If `/usr/sbin/go2rtc` is not installed yet, `cunea-p2p-agent.sh` stays safely in `lan-only` status without failing.

## Installed Files & Security Defaults

| Path | Mode | Purpose |
| --- | --- | --- |
| `/usr/sbin/cunea-p2p-agent.sh` | `0755` | POSIX `sh` / BusyBox supervisor that checks loopback RTSP, supervises loopback-bound `go2rtc` (`127.0.0.1:1984`), and writes health JSON to `/tmp/cunea-p2p-status.json` |
| `/etc/init.d/S96cunea-p2p` | `0755` | SysV init script (`start\|stop\|restart\|status`) managing `/var/run/cunea-p2p.pid` |
| `/var/www/x/cunea-p2p.cgi` | `0755` | Read-only private-LAN status endpoint returning `{ p2pSupported, enabled, running, mode, relayConfigured }` with zero secrets exposed |
| `/etc/cunea-p2p.conf` | `0600` | Root-only configuration (`ENABLE_P2P`, `RELAY_URL`, `NODE_ID`, `RTSP_URL`, `GO2RTC_BIN`) |

Security highlights:
- `install.sh` requires `wss://` (TLS) for `--relay-url` and rejects plaintext `ws://`.
- `go2rtc` binds its HTTP API strictly to `127.0.0.1:1984` and never records or uploads video to cloud storage.
- `cunea-p2p.cgi` rejects non-`GET` methods and non-RFC1918/non-local source IPs, and never returns relay URLs, node IDs, or keys.

## Install, Inspect, and Uninstall

Preview the install plan without touching the camera:

```sh
./camera/cunea-p2p/install.sh camera.local --dry-run --relay-url wss://relay.example/ws
```

Install onto your Thingino camera over root SSH:

```sh
./camera/cunea-p2p/install.sh camera.local --relay-url wss://relay.example/ws
```

Check local read-only status from a device on the same LAN:

```sh
curl -s http://camera.local/x/cunea-p2p.cgi
```

Uninstall cleanly:

```sh
./camera/cunea-p2p/install.sh camera.local --uninstall
```
