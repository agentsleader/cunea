# mmWave + Climate Sense Puck

A USB-powered CNP v0.1 `sense` node for temperature, humidity, and radar integration. The sketch reads SHT41 climate data and recognizes frames from either radar family. It reports the radar link’s framing status. Presence, breathing, posture, and CO₂ event decoding are follow-on work.

## Bill of materials

The **$18–$28 USD** target is for the 24 GHz/SHT41 build using commodity modules, before shipping and tools.

| Qty | Part | Selection | Target cost |
| ---: | --- | --- | ---: |
| 1 | ESP32-C6 or ESP32-S3 board | USB-capable module breakout with the pins below exposed. The reference pin map uses DevKitC-1 headers. | $5–$7 |
| 1 | 24 GHz UART radar | Hi-Link HLK-LD2410 or LD2410C, 5 V module supply. | $4–$6 |
| 1 | SHT41 climate breakout | 3.3 V I²C, address `0x44`. | $4–$6 |
| 1 set | Pairing button and wiring | Normally open momentary switch, headers or perfboard, short leads, decoupling, and I²C pull-ups if missing on the breakout. | $2–$4 |
| 1 set | Power and enclosure | 5 V USB source and cable, vented plastic shell, fasteners or adhesive mount. | $3–$5 |

Two optional modules raise the cost above this baseline. The Seeed MR60BHA1 is a 60 GHz radar for single-target, stationary breathing-motion experiments. Substitute it for the LD2410 and set `kUseMr60bha1` in the sketch. The SCD41 is a true CO₂ sensor at `0x62`. Add it to the same I²C bus, or use it in place of the SHT41 with a separate SCD41 driver. It reports CO₂, temperature, and humidity using its own commands and sampling cadence. The board firmware supplied here reads only the SHT41. Allow regulator headroom for SCD41 peak current and check the optional parts’ prices before sourcing. [MR60BHA1 product data](https://www.seeedstudio.com/60GHz-mmWave-Radar-Sensor-Breathing-and-Heartbeat-Module-p-5305.html) · [SCD4x datasheet](https://sensirion.com/media/documents/48C4B7FB/67FE0194/CD_DS_SCD4x_Datasheet_D1.pdf)

## Wiring

Pin numbers are ESP GPIO numbers. Check the exact headers and power routing of your board variant before wiring. Use a single USB power source with enough 5 V rail capacity for the ESP32, radar, and accessory load. If the board’s USB 5 V header cannot supply the radar, branch the same regulated 5 V supply before the board. Tie every ground together and use only one feed into the ESP32.

| Signal | ESP32-C6 DevKitC-1 | ESP32-S3 DevKitC-1 | Peripheral connection |
| --- | --- | --- | --- |
| SHT41/SCD41 supply | 3V3 | 3V3 | I²C breakout VCC if rated for 3.3 V. Size the supply for the SCD41 peak load if fitted. |
| I²C SDA | GPIO20 | GPIO8 | SDA on both breakouts. Pull up to 3.3 V. |
| I²C SCL | GPIO21 | GPIO9 | SCL on both breakouts. Pull up to 3.3 V. |
| Radar supply | 5 V rail | 5 V rail | LD2410 VCC or MR60BHA1 5V. |
| UART1 RX | GPIO18 | GPIO17 | Radar TX. |
| UART1 TX | GPIO19 | GPIO18 | Radar RX. Receive-only bring-up can leave this wire disconnected. |
| Pair button | GPIO22 | GPIO4 | Normally open switch to GND. The firmware enables the GPIO’s internal pull-up. |
| Common ground | GND | GND | Radar, climate sensor, supply, and switch. |

Use short I²C leads and 100 kHz. If the breakouts lack pull-ups, start with one pair of 4.7 kΩ resistors and check the bus when both breakouts are attached. Use 3.3 V logic at the ESP32 end of UART. The LD2410 family reference uses 256000 baud, 8N1. The MR60BHA1 uses 115200 baud, 8N1. Verify signal levels for the exact module revision and add translation if a UART pin exceeds the ESP32 rating. Identify pins by the module label and diagram, since the module header order varies. [C6 header guide](https://documentation.espressif.com/api/resource/path/docs/projects/esp-dev-kits/en/latest/esp32c6/esp32-c6-devkitc-1/user_guide.html) · [S3 header guide](https://documentation.espressif.com/api/resource/path/docs/projects/esp-dev-kits/en/latest/esp32s3/esp32-s3-devkitc-1/user_guide_v1.1.html) · [LD2410 module manual](https://datasheet.lcsc.com/lcsc/2209290930_HI-LINK-HLK-LD2410-P_C5183133.pdf) · [MR60BHA1 wiring](https://wiki.seeedstudio.com/Radar_MR60BHA1/) · [SHT4x datasheet](https://sensirion.com/media/documents/33FD6951/662A593A/HT_DS_Datasheet_SHT4x.pdf)

## Enclosure and placement

- Put the radar behind a plain, thin, non-metallized plastic face. Keep the antenna clear of wiring, screws, batteries, and foil. Check detection zones with the cover fitted. Reflections and through-wall pickup can change coverage.
- Vent the climate chamber directly to room air and separate it from the ESP32, power regulator, and radar heat. Leave clearance for the sensor ports and compare settled readings to a reference with the case both open and closed.
- Recess the pairing button but leave it finger-accessible. Strain-relieve the USB cable and secure the enclosure where it cannot fall into or near a crib or be reached by young children. Establish a clear detection area on the bench before mounting.

## Build and claim

1. Copy `firmware.ino` into a local sketch directory named `firmware`. Open it in Arduino IDE with Arduino-ESP32 3.3.x and select **ESP32C6 Dev Module** or **ESP32S3 Dev Module**. The sketch uses only libraries bundled with the board core. Set `kNodeId` to a unique opaque DNS label, and fill `kWifiSsid`, `kWifiPassword`, and `kCoreOrigin` in the local copy. Keep configured sketches and binaries with credentials private. [Arduino-ESP32 release reference](https://github.com/espressif/arduino-esp32/releases/tag/3.3.7)
2. On a compatible Core maker listener, authorize `sense` for that node ID and provision a short-lived claim code into `kClaimCode`. The code is 32 random bytes encoded as 43 unpadded base64url characters. Use an origin with scheme and host and optional port (for example `https://core.example:8443`) and no path or trailing slash. Set `kCoreCaPem` to a Core CA certificate obtained independently and `kNtpServer` to a reachable local time source. Certificate validation requires a matching hostname and valid time. For a synthetic isolated bench only, set `kAllowPlaintextHttp` and use an origin such as `http://bench.example:8080` with disposable credentials. Each profile needs the maker claim route and telemetry receiver described below.
3. Flash and join the configured Wi-Fi. Browse `_cunea-node._tcp` and fetch `GET /api/cnp/v0/info` at the advertised port (8080 in this sketch). It reports version, node ID, role, profile, and claim state. Hold the separate button for two seconds to open a one-minute claim window. Once connected and ready for its configured transport, the puck sends one claim attempt. If delivery fails, release the button and hold again with a valid code.
4. The puck sends `POST /api/nodes/{id}/claim` with `Authorization: Bearer <claim-code>` and JSON containing `cnp_version`, `node_id`, and `role`. The receiver verifies the owner’s enrollment, then returns `200 text/plain` with a 43-character base64url telemetry token, `Content-Length: 43`, and `Cache-Control: no-store`. The body has no newline. The puck stores the token in flash preferences for this ID and Core origin. For transfer to a new household or after a revoked token, revoke the credential on Core, erase the device’s flash, and flash with a fresh claim code.
5. Confirm initial claim, reboot and resume, and disconnect recovery. Verify that a short press and a held-at-boot button leave the node unclaimed. After a successful HTTPS run, try a wrong CA and confirm telemetry fails. Unplug the climate sensor and verify null measurements with `unavailable` status. Observe the serial console at 115200 baud for status codes.

The receiver and a deployable Core image are separate from the sketch. Server-verified HTTPS, a scoped bearer token, and a physical claim are the maker profile. Use a restricted LAN with a trusted operator and no raw media. An ordinary development board stores credentials in flash that someone with physical access may read.

## Telemetry

Send `POST /api/nodes/{id}/telemetry` with `Content-Type: application/json` and `Authorization: Bearer <telemetry-token>`. The receiver binds the token to the exact enrolled node and returns `204` after acceptance. The sketch samples approximately every 15 seconds while connected. It discards failed periodic readings and suspends posting after `401` or `403` until re-enrollment, or until the receiver restores authorization and the board is restarted.

```json
{
  "cnp_version": "0.1",
  "node_id": "sense-01",
  "boot_id": "8d30f92a94eb476f80dbcf0513d2ace7",
  "seq": 1,
  "type": "sense.environment.sample",
  "tier": "semantic_only",
  "observed_at": null,
  "uptime_ms": 15342,
  "data": {
    "climate_status": "ok",
    "temperature_c": 23.50,
    "humidity_pct": 51.20,
    "radar_status": "framing_only",
    "radar_frame_seen": true
  }
}
```

`seq` increments per sample within a boot, and `uptime_ms` uses the boot’s monotonic clock. Core adds receive time and placement. An I²C error or CRC failure yields `climate_status: "unavailable"` and null values. `radar_frame_seen` indicates that the parser accepted an outer frame within the last five seconds. It expresses no occupancy or physiological reading. The parser discards payloads after checking framing. No raw radar data leaves the node.
