# Wi-Fi CSI Contact-Free Breathing & Presence Radar ($5 ESP32-C6)

A **$5 USB-powered CNP v0.1 `sense` node** that turns a single bare ESP32-C6 development board into a contact-free Wi-Fi Channel State Information (CSI) presence and breathing-band radar—no external mmWave radar module required.

The ESP32-C6 captures OFDM subcarrier amplitude matrices from normal LAN Wi-Fi traffic using `esp_wifi_set_csi_rx_cb`, extracts a rolling subcarrier variance and `0.25–1.2 Hz` (`15–72 BPM`) respiratory envelope on-device, and posts compact **semantic-only** CNP v0.1 JSON telemetry (`presence` + `mmwave_breathing`) to Cunea Core over your local network. Raw CSI data never leaves the microcontroller.

> **Important non-medical notice:** Wi-Fi CSI breathing and presence sensing is an experimental, contact-free environmental signal for convenience and home automation. It is **not** a medical device, apnea alarm, or SIDS prevention system, and must never replace direct caregiver supervision or clinical monitoring.

## Bill of materials

Total hardware cost is **$5–$8 USD** before shipping, because the Wi-Fi 6 radio inside the ESP32-C6 *is* the radar.

| Qty | Part | Selection | Target cost |
| ---: | --- | --- | ---: |
| 1 | ESP32-C6 development board | ESP32-C6-DevKitC-1, SuperMini, or XIAO ESP32C6 (USB-C powered, onboard PCB antenna). | $4–$6 |
| 1 | USB-C power cable & 5 V supply | Any clean 5 V / 1 A USB wall adapter. | $1–$2 |
| 1 (optional) | External pairing button | Uses the onboard `BOOT` button (`GPIO9`) by default, or wire a recessed momentary switch to `GPIO22` + `GND`. | $0–$1 |

## How it works

1. **Steady 20 Hz CSI sampling:** While associated with your local Wi-Fi router, the node sends a tiny 4-byte UDP probe packet to the LAN gateway every 50 ms (`20 Hz`) so the radio receives a steady stream of Wi-Fi frames with CSI metadata even when the room is idle.
2. **On-device subcarrier amplitude extraction:** Inside the Wi-Fi CSI callback (`esp_wifi_set_csi_rx_cb`), the firmware computes the mean amplitude and cross-subcarrier variance across valid OFDM subcarriers and pushes a compact scalar sample into a lock-free ring buffer.
3. **Presence & `0.25–1.2 Hz` breathing envelope DSP:** The main loop resamples incoming CSI amplitudes onto a uniform 20 Hz grid, tracks an adaptive noise floor for **presence** and **motion level** (`still`, `subtle`, `active`), and runs a first-order `0.25–1.2 Hz` bandpass cascade plus peak-interval / autocorrelation scoring to estimate respiratory cadence when the room is occupied and still.
4. **Local-only semantic telemetry:** Every 5 seconds, the board posts a compact JSON payload to `POST /api/nodes/{id}/telemetry` using its scoped CNP v0.1 bearer token.

## Placement tips

- **Create a clean Fresnel zone:** Place the ESP32-C6 `1–3 m` from the sleeping area with a clear line across the mattress toward your Wi-Fi access point. Chest micro-motion modulates the multipath reflection between the AP and the ESP32-C6.
- **Avoid moving metal and fans:** Ceiling fans, oscillating nursery fans, and pets walking between the AP and the board create strong `0.25–1.2 Hz` multipath oscillations that can mimic breathing.
- **Keep cables out of reach:** Mount the USB-powered board securely on a wall shelf or dresser well away from the crib and out of reach of children.
- **Let it calibrate for 15 seconds:** Power on the board in an empty room (or quiet baseline) so the adaptive variance floor settles cleanly.

## Wiring (optional external pair button)

No soldering is required if you use the board's built-in `BOOT` button (`GPIO9` on ESP32-C6 DevKitC-1). If you prefer an external enclosure button, update `kPairPin` in `firmware.ino` to `22` and connect a normally open momentary switch between `GPIO22` and `GND` (internal pull-up is enabled in firmware).

## Build and claim (2-step CNP v0.1 pairing)

1. Copy `firmware.ino` into a local Arduino sketch directory named `firmware`.
2. Open it in Arduino IDE with **Arduino-ESP32 3.3.x** and select **ESP32C6 Dev Module** (the sketch also supports ESP32-S3 via compile-time CSI configuration). No third-party libraries are required—everything uses the bundled ESP32 core and `esp_wifi.h`.
3. Edit only your local copy (never commit credentials):
   - `kNodeId`: unique lowercase DNS label, e.g. `"sense-csi-01"`
   - `kWifiSsid`: your local 2.4 GHz Wi-Fi name, e.g. `"example-ssid"`
   - `kWifiPassword`: your Wi-Fi password
   - `kCoreOrigin`: your Cunea Core origin, e.g. `"https://core.example:8443"`
   - `kCoreCaPem` & `kNtpServer`: Core CA certificate PEM and reachable local NTP server (for isolated bench testing only, you may set `kAllowPlaintextHttp = true` with an RFC 5737 / local lab origin such as `"http://192.0.2.10:8080"`).
   - `kClaimCode`: 43-character unpadded base64url claim code provisioned on Cunea Core for `kNodeId`.
4. Flash the board and open the Serial Monitor at `115200` baud. Once connected to Wi-Fi, the node advertises `_cunea-node._tcp` on port `8080` (`GET /api/cnp/v0/info`).
5. **Step 2 (Physical confirmation):** Hold the pairing button (`GPIO9` BOOT button) for **2 seconds** to open a 60-second claim window. The board sends `POST /api/nodes/{id}/claim` with `Authorization: Bearer <claim-code>`, stores the returned 43-character telemetry token in NVS `Preferences`, and immediately begins posting CSI radar telemetry.

## Telemetry format

The node sends `POST /api/nodes/{id}/telemetry` with `Content-Type: application/json` and `Authorization: Bearer <telemetry-token>` every 5 seconds while connected (expecting HTTP `204`). Posting pauses automatically on `401` or `403` until credentials are renewed.

```json
{
  "cnp_version": "0.1",
  "node_id": "sense-csi-01",
  "boot_id": "4f91a20bc73e4c9288f6c4a0b52f1d19",
  "seq": 14,
  "type": "sense.csi_radar.sample",
  "tier": "semantic_only",
  "observed_at": null,
  "uptime_ms": 70241,
  "data": {
    "sensor_kind": "wifi_csi",
    "presence": true,
    "motion_level": "subtle",
    "mmwave_breathing": {
      "status": "detected",
      "rate_bpm": 26.4,
      "confidence": 0.78,
      "band_hz": [0.25, 1.20]
    },
    "csi_packets_per_sec": 19.6,
    "rssi_dbm": -48
  }
}
```

### Status values for `mmwave_breathing.status`

| Status | Meaning |
| --- | --- |
| `calibrating` | Collecting initial CSI window (`< 8 s` of packets at `>= 8 pkt/s`). |
| `no_presence` | Subcarrier variance is at the empty-room noise floor (`presence: false`). |
| `motion_artifact` | Gross movement detected (`motion_level: "active"`); breathing rate suppressed to avoid false numbers. |
| `detected` | Room occupied and still; periodic respiratory envelope found inside `0.25–1.2 Hz` (`15–72 BPM`). |
| `uncertain` | Presence detected, but respiratory periodicity confidence is below threshold. |
