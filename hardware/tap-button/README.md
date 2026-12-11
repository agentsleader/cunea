# Cunea Crib Tap Button ($4 ESP32-C3)

A tiny, silent, battery-powered CNP v0.1 `sense` button you stick to the outside of the nursery doorframe or dresser—no glowing phone screen at 3 AM. One tap logs your check-in and pauses nursery alerts for 15 minutes; double-tap toggles soothing brown noise; hold 2 seconds to quietly summon your partner.

Built around a **$2–$3 ESP32-C3 SuperMini**, a soft-touch momentary switch, and a small protected LiPo cell, the button sleeps in deep sleep (~15–45 µA depending on regulator quiescent current) between taps for multi-month battery life.

## Bill of materials

Total prototype cost is **$4–$7 USD** before shipping and enclosure.

| Qty | Part | Selection | Target cost |
| ---: | --- | --- | ---: |
| 1 | ESP32-C3 SuperMini | Compact USB-C ESP32-C3 board with onboard LED (`GPIO8`) and `BOOT` button (`GPIO9`). | $2.00–$3.00 |
| 1 | Momentary tactile switch | Soft-click / silent silicone dome or 12 mm panel-mount NO switch (wired to `GPIO3` + `GND` for deep-sleep wakeup). | $0.50–$1.00 |
| 1 | Protected 3.7 V LiPo cell | 300–500 mAh single-cell pack with built-in PCM protection circuit (or omit and power via USB-C for an always-awake desk button). | $1.50–$2.50 |
| 1 (optional) | Battery charger + 3.3 V LDO | TP4056/MCP73831 USB-C charger + low-Iq 3.3 V LDO (such as HT7333 or MCP1700) if your SuperMini lacks battery pads, plus two 100 kΩ resistors for optional battery ADC sensing. | $0.50–$1.00 |
| 1 (optional) | Status LED & resistor | Uses the onboard `GPIO8` LED by default; optionally add an external warm-dim LED + 1 kΩ resistor to `GPIO8` or a spare GPIO. | $0.00–$0.25 |

> **Child-safety placement notice:** Mount the button **outside** the crib reach zone (for example, on the nursery doorframe, changing table, or nursing chair arm). Keep LiPo cells enclosed in a screw-fastened plastic case well out of reach of children.

## Multi-gesture controls

Every gesture gives subtle visual confirmation on the status LED without waking a sleeping baby:

| Gesture | Timing | Hub API action | LED confirmation |
| --- | --- | --- | --- |
| **Single tap** | Short press (`< 650 ms`) | Logs caregiver check-in and pauses alerts for 15 minutes (`POST /api/nursery/pause` `{"minutes":15}` + `POST /api/nursery/care` `{"text":"Parent check-in via tap button"}`). | 1 gentle blink |
| **Double tap** | Two short presses within `400 ms` | Toggles the mathematical Brown Noise soothing curtain (`POST /api/camera/soothe` `{"sound":"brown","durationSeconds":60}` or `{"sound":"stop"}`). | 2 quick blinks |
| **Long press** | Hold `2–7.9 s` | Quietly escalates / summons the on-call partner (`POST /api/nursery/shift/escalate`). | 3 slow pulses |
| **Very long press** | Hold `>= 8 s` | Enters CNP v0.1 pairing mode (`POST /api/nodes/claim`, role `"sense"`, capabilities `["button"]`, `dataTier: "semantic_only"`). | Rapid strobe during claim, then 1.5 s solid glow on success |

## Wiring

Pin numbers are ESP32-C3 GPIO numbers. Internal pull-up (`INPUT_PULLUP`) is enabled in firmware—no external pull-up resistor is required.

| Signal | ESP32-C3 SuperMini | Connection |
| --- | --- | --- |
| Tactile button (battery / deep sleep) | `GPIO3` (RTC GPIO) | Normally open momentary switch to `GND`. **Required for deep-sleep wakeup** because ESP32-C3 only wakes from deep sleep on RTC GPIOs (`GPIO0`–`GPIO5`). |
| Built-in `BOOT` button (USB bench mode) | `GPIO9` | No soldering required when `kEnableDeepSleep = false` and `kButtonPin = 9`. (`GPIO9` is not an RTC GPIO and cannot wake the chip from deep sleep.) |
| Status LED | `GPIO8` | Onboard ESP32-C3 SuperMini LED (active-low by default; adjust `kLedActiveLow` if wiring an active-high external LED). |
| Battery ADC (optional) | `GPIO0` | Midpoint of a `100 kΩ / 100 kΩ` divider from `VBAT` to `GND` (`kBatteryAdcPin = 0`; set to `-1` if not fitted). |
| Common ground | `GND` | Switch return, battery negative, and divider ground. |

## Build and claim (CNP v0.1)

1. Copy `firmware.ino` into a local Arduino sketch directory named `firmware`.
2. Open it in Arduino IDE with **Arduino-ESP32 3.3.x** and select **ESP32C3 Dev Module** (enable **USB CDC On Boot** if viewing serial logs over the native USB-C port). No third-party libraries are required.
3. Edit only your private local copy (never commit Wi-Fi credentials or tokens):
   - `kNodeId`: unique lowercase DNS label, e.g. `"tap-crib-01"`
   - `kWifiSsid`: your local 2.4 GHz Wi-Fi name, e.g. `"example-ssid"`
   - `kWifiPassword`: your Wi-Fi password
   - `kDefaultHubOrigin`: fallback Cunea Hub origin, e.g. `"http://cunea.example:4310"` or `"http://192.0.2.10:4310"` (automatically updated via `_cunea._tcp` mDNS discovery and cached in NVS for fast deep-sleep wakeups)
   - `kPairCode`: 6-digit pairing code started on your Cunea Hub (`POST /api/nodes/pair/start`)
   - `kEnableDeepSleep`: keep `true` for battery builds wired to `GPIO3`, or set `false` (and `kButtonPin = 9`) for USB-powered bench testing with the onboard `BOOT` button
4. Flash the ESP32-C3 SuperMini.
5. Start node pairing on Cunea Hub, then **hold the button for 8 seconds** until the LED strobes. The button claims its CNP v0.1 token (`role: "sense"`, `capabilities: ["button"]`), stores the token and node UUID in NVS `Preferences`, and confirms with a steady 1.5-second glow.

## Power and deep-sleep notes

- **Fast wake-to-post cycle:** To keep battery drain minimal, the firmware caches the resolved Cunea Hub origin in NVS `Preferences` and skips mDNS queries on normal wakes unless the cached Hub does not answer.
- **RTC state persistence:** Brown-noise toggle state (`sootheActive` and expiry) lives in `RTC_DATA_ATTR` so double-tap toggling works reliably even across deep-sleep cycles.
- **Wake latency compensation:** Cold boot from ESP32-C3 deep sleep takes ~200–300 ms before `setup()` reads the button pin. The sketch accounts for this in `kWakeBootCompensationMs` so a 2-second hold or 8-second pairing hold feels natural from both deep sleep and awake idle states.
- **Revocation / transfer:** Revoke the node on Cunea Hub, erase ESP32-C3 flash (`esptool.py erase_flash`), and re-flash with a fresh pairing code.
