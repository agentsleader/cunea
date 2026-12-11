# Cunea

**A local-first spatial home, camera, and AI services engine** — built for private, low-latency nursery and home intelligence without mandatory cloud servers.

Cunea pulls a single RTSP/RTSPS feed from your LAN camera, fans it out over sub-second WebRTC + 48 kHz Opus audio via `go2rtc`, runs motion-gated local (or private-devbox) vision, audio, breathing, and gesture monitoring, and acts as an open **CNP v0.1 Spatial Node Hub** with Home Assistant MQTT auto-discovery and a local read-only **MCP Server**.

---

## Highlights

- **Zero-cloud, LAN-only by default** — binds to `127.0.0.1:4310`, enforces private-LAN SSRF guards, stores credentials and pins in `0600` files under `~/.cunea/`, and supports trust-on-first-use (TOFU) SHA-256 TLS certificate pinning for HTTPS/RTSPS cameras.
- **Ultra-low-latency streaming & talkback** — `go2rtc` H.264 passthrough + clean 48 kHz Opus audio, two-way talkback, and full-resolution local snapshots.
- **Motion-gated Vision AI (Ollama, Apple Silicon MLX-VLM & Devbox)** — Stage-1 pixel motion gate prevents idle GPU/CPU burn; Stage-2 vision runs via `Ollama`, native Apple Silicon `MLX-VLM` (`VLM_PROVIDER=mlx`), or any OpenAI-compatible server locally or on an opt-in private LAN/Tailscale devbox (`VLM_ALLOW_PRIVATE=1`).
- **30-Second H.264 Event Ring Buffer & Milestones** — zero-re-encode rolling segment buffer from `go2rtc` that auto-saves private MP4 clips (`0600`) on roll or sound alerts, with milestone pinning protected from auto-pruning.
- **Smart Nursery & Room Signals**
  - Draggable crib region-of-interest (ROI) masking, parent-in-room alert auto-pause, stirring grace period, 1-tap VLM **Safe-Sleep Pre-Flight Check**, and custom plain-English watch rules.
  - **Zero-Touch Sleep & Wake-Window Coach** + **1-Tap Printable Pediatrician Dossier** (`GET /api/nursery/dossier?format=html`) summarizing symptoms, sleep bouts, climate, breathing wellness, and local clips.
  - **Contact-free breathing wellness monitor** — pure-TypeScript sub-pixel DFT respiratory rhythm estimator (`18–72 breaths/min`, `0.30–1.20 Hz`) strictly inside the Crib ROI, rejecting gross motion and frozen video (`wellnessOnly: true`).
  - **Parent voice "Shhh" bank & adaptive auto-soother** — stores local 16 kHz mono PCM voice clips (`~/.cunea/soothe-clips/`, `0600`), streams looped audio over Thingino talkback, learns which sound settles each camera fastest, and fades out early once baby is quiet.
  - Continuous audio monitor with cry detection and nursery sound classification (`quiet`, `white_noise`, `baby_cry`, `cough_or_gag`, `outside_rumble`, `brief_bang`).
  - Native **Apple Vision Neural Engine** hand-pose gesture engine on macOS (`services/monitor/src/gestures-vision.swift`) with hold-to-confirm silent parent gestures and baby-hand size/ROI guards.
- **Spatial Node Hub (CNP v0.1), Life-Stage Packs & Local MCP**
  - Pair Eye, Sense (60 GHz mmWave + climate), Brain, and Companion nodes over single-use codes + SHA-256 tokens, route telemetry through a typed local event bus + automation rules, and toggle modular life-stage packs (`nursery`, `home-security`, `elder-care`, `pet-watch`).
  - Built-in local read-only **MCP Server** (`POST /api/mcp`) so local AI agents can query home state, nodes, sleep summary, events, packs, and sanitized audit entries with zero credential exposure.
  - Zero-dependency **Home Assistant MQTT v3.1.1 Auto-Discovery Bridge** (`MQTT_BROKER_URL`, LAN-only SSRF-safe).
  - Open reference hardware blueprints under [hardware/](hardware/README.md) (ESP32-C6/S3 mmWave + Climate Sense Puck with compiled `firmware.ino`, and E-Ink Pebble Companion).
- **Opt-in Home Wi-Fi Mobile Pairing** — set `LAN_BIND=1` to pair mobile clients directly on your local Wi-Fi using single-use 5-minute 6-digit codes + SHA-256 revocable bearer tokens (zero cloud, zero VPN required; revoking a device immediately closes active streams).
- **Camera Discovery & Thingino Controls** — pure-Node mDNS discovery (`_thingino._tcp`, `_rtsp._tcp`, `_rtsps._tcp`, `_https._tcp`), opt-in ONVIF WS-Discovery, one-time API-key pairing, an optional [physical button pairing add-on](camera/cunea-pairing/README.md) for Thingino firmware, and hardware controls (nightlight, stealth LED, privacy shutter, zoom, mic DSP, microSD recording, timelapse).
- **WhatsApp photo delivery** — send saved or live snapshots (and opt-in alert photos with 60s cooldown) via a self-hosted local WAHA bridge (LAN-only, QR scan) or official Meta WhatsApp Cloud API (`v22.0`).
- **Scoped Guest Links & Verifiable Audit Log** — time-boxed read-only guest links with SHA-256 hashed tokens, SDP candidate stripping, server-side WebRTC stream cut-off on revoke, and a hash-chained tamper-evident JSONL audit log.

---

## Requirements

- **Node.js** `24.12+` (native TypeScript execution and `node:test`)
- **FFmpeg** (including `ffprobe`) on `PATH`
- **go2rtc** binary for live WebRTC/MSE media (`GO2RTC_BIN=/path/to/go2rtc`)
- *(Optional)* **Ollama** or any OpenAI-compatible VLM server for vision analysis
- *(Optional, macOS)* Xcode Command Line Tools (`swiftc`) for the Apple Vision hand-gesture engine

---

## Quick Start

### 1-Command Docker (Recommended for Self-Hosting)

```sh
docker compose up -d
```

Bundles Node.js 24, FFmpeg, and pinned `go2rtc` binaries (`amd64` / `arm64`) with persistent state in `/data`.

### Run Natively

```sh
npm install
GO2RTC_BIN=/path/to/go2rtc npm start
```

The monitor API starts on `http://127.0.0.1:4310` and stores local state under `~/.cunea/`.

### Connect a Local or Private Devbox VLM

```sh
# Local Ollama
VLM_MODEL=qwen3-vl:8b npm start

# Trusted LAN or Tailscale devbox (explicit opt-in)
VLM_ALLOW_PRIVATE=1 \
VLM_BASE_URL=http://<devbox-lan-or-tailnet>:11434/v1 \
VLM_MODEL=qwen3-vl:8b \
npm start
```

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4310` | HTTP listen port (`127.0.0.1` by default) |
| `LAN_BIND` | `0` | Set to `1` to enable opt-in Home Wi-Fi LAN listener with bearer-token mobile pairing |
| `GO2RTC_BIN` | — | Path to the `go2rtc` binary |
| `VLM_PROVIDER` | `ollama` | Vision backend: `ollama`, `mlx` (Apple Silicon `mlx_vlm.server`), or `openai-compatible` |
| `VLM_MODEL` | *(off)* | Enables Stage-2 VLM detection (e.g. `qwen3-vl:8b`) |
| `VLM_BASE_URL` | `http://127.0.0.1:11434/v1` | VLM endpoint (defaults to `http://127.0.0.1:8080` for `mlx`) |
| `VLM_ALLOW_PRIVATE` | `0` | Set to `1` to allow RFC1918 LAN / Tailscale (`100.64.0.0/10`, `*.ts.net`) VLM hosts |
| `MOTION_GATE` | `1` | Stage-1 pixel motion gate (`0` to run VLM on every sample) |
| `MQTT_BROKER_URL` | *(off)* | Optional LAN `mqtt://` or `mqtts://` broker URL for Home Assistant auto-discovery |

---

## Core API Overview

Write endpoints require the local browser-guard header `X-Cunea-Client: 1`.

- **Live events & media:** `GET /api/stream` (SSE), `GET /api/snapshot`, `POST /api/live/webrtc`, `POST /api/live/talk`
- **Mobile LAN pairing:** `GET /api/mobile/devices`, `POST /api/mobile/pair/start`, `POST /api/mobile/claim`, `DELETE /api/mobile/devices/:id`
- **Cameras & discovery:** `GET /api/camera/discover[?onvif=1]`, `POST /api/camera/pair`, `POST /api/camera/watch`, `GET/POST /api/camera/controls`
- **Nursery engine:** `GET/POST /api/nursery/config`, `POST /api/nursery/safe-sleep`, `GET /api/nursery/sleep-coach`, `GET /api/nursery/dossier`, `GET/POST/DELETE /api/nursery/voice-clips`, `GET /api/nursery/gestures`, `GET /api/nursery/sleep`, `GET /api/nursery/audit`
- **Clips & snapshots:** `GET /api/clips`, `POST /api/clips/capture`, `GET /api/clips/:id/video`, `POST /api/clips/:id/milestone`, `GET/POST/DELETE /api/snapshots`, `GET/POST /api/whatsapp/config`, `POST /api/snapshots/:id/whatsapp`, `POST /api/whatsapp/send-live`
- **Spatial nodes, packs & MCP:** `GET /api/nodes`, `POST /api/nodes/pair/start`, `POST /api/nodes/claim`, `POST /api/nodes/:id/telemetry`, `GET/POST /api/packs`, `GET/POST/DELETE /api/automations`, `POST /api/mcp`
- **Guest links:** `GET/POST /api/guests`, `POST /api/guests/revoke`, `GET /guest/:token` (returns authorized SSE + WebRTC endpoints as JSON)

---

## Repository Layout

```text
packages/shared/         Shared TypeScript event, camera, node, and nursery contracts (@cunea/shared)
services/monitor/        Headless monitor server, detectors, ring buffer, MCP, HA MQTT bridge, tests
camera/cunea-pairing/    Optional BusyBox physical-button pairing add-on for Thingino cameras
hardware/                Open reference blueprints (ESP32 mmWave/Climate Sense Puck, E-Ink Pebble)
docs/findings/           Hardware & local VLM benchmark notes
Dockerfile               1-command Node 24 + FFmpeg + go2rtc container setup
```

---

## Verify & Evaluate

```sh
npm run typecheck
npm test
npm run breathing -- --simulated --bpm 36
npm run reflux -- --clip fixtures/staged-roll.mp4 --simulated
```

`npm test` generates synthetic video and JPEG fixtures under `fixtures/` (or run `npm run fixtures` directly). To evaluate your own local recording, pass its path via `--clip`.

See [docs/findings/](docs/findings/) for historical camera, RTSP recovery, and VLM evaluation notes.

---

## License & Security

- **License:** [GNU Affero General Public License v3.0 (AGPL-3.0-only)](LICENSE). Commercial licensing inquiries are welcome for closed-source integrations.
- **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
- **Security:** See [SECURITY.md](SECURITY.md) for responsible disclosure and local threat-model details.
