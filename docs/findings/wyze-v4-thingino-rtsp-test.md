# Wyze Cam v4 (Thingino) Live RTSP & Recovery Test (Milestone 1 — Test #3)

- **Date:** 2026-12-09
- **Hardware:** Wyze Cam v4 (`WYZEC4`, Ingenic T41NQ, Wi-Fi `ATBM6062S`)
- **Firmware:** Thingino `master-2026-12-04` flashed via verified `wyze-cam-4-sd.zip` (audit record)
- **Host / Software:** Apple M4 Max (36 GB RAM), `../..` (`services/monitor` + Expo Web viewer), Ollama `qwen3-vl:8b`

---

## Results Summary

| Check | Result | Notes |
|---|---|---|
| Thingino SD card flash (`wyze-cam-4-sd.zip`) | **Pass** | Auto-backed up stock firmware to `wyze-backup/full-backup.bin`, flashed verified official Thingino image, booted into provisioning portal (`THINGINO-xxxx` / `192.0.2.10`). |
| Local Wi-Fi provisioning & mDNS (`camera.example`) | **Pass** | Joined 2.4 GHz Wi-Fi (`192.0.2.10`); HTTP (`80`), HTTPS (`443`), RTSP (`554`), Raptor (`8554`), and SSH (`22`) all reachable locally. |
| RTSP `/ch0` main stream (`2560×1440`, H.264 High @ 25 fps + AAC) | **Pass** | Razor-sharp 2.5K QHD full-FOV image with accurate color. |
| RTSP `/ch1` substream (`640×360`, H.264 @ 25 fps + AAC) | **Fail (firmware bug)** | Corrupted on Thingino `master-2026-12-04` for T41NQ: cropped to top-left quadrant with green/purple chroma plane corruption. **Always use `/ch0`.** |
| Live ingestion into Cunea + `qwen3-vl:8b` | **Pass** | `status: online`, live frames sampled cleanly, `Can’t tell` on non-crib view, **0 false alerts**. |
| Unplug camera → `Camera offline` | **Pass** | Flipped cleanly to **Camera offline** within ~4s with no frozen-frame false alerts. |
| Replug camera → automatic recovery | **Pass** | Automatically reconnected to **Stream online** and resumed fresh position readings once Thingino finished booting (~25–35s). |

---

## Observations & Follow-Ups

1. **Upgrade Cunea live browser preview to full resolution:** Milestone 1's viewer currently displays the VLM sampler's downscaled `768×432` JPEG snapshots (`-q:v 4`, ~17 KB @ 2 fps), which looks soft and choppy compared to the camera's native `2560×1440 @ 25 fps` `/ch0` stream. Split the pipeline so the browser plays full-res video (zero-reencode `ffmpeg -c:v copy` fMP4/MSE or WebRTC) while the VLM samples lightweight frames in the background.
2. **Staged practice-doll evaluation on real camera:** Still need to record and score live doll scenes over the actual crib (complete rolls, partial rolls, head turns, empty crib, blocked view, daylight + IR night mode).
3. **Security housekeeping:**
   - Change the default RTSP credentials (`thingino:thingino`) at `http://camera.example`.
   - Copy `wyze-backup/full-backup.bin` off the microSD card to safe storage on the Mac.
   - Keep the camera on an isolated local LAN/IoT VLAN per thingino-firmware-security-audit.md.
