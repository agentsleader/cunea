# E-Ink Pebble Companion

Pebble is a palm-sized, battery-powered CNP v0.1 `companion` for receiving and acknowledging local alerts. Build the first prototype with local Wi-Fi. The off-grid design uses a direct Sub-GHz link to a battery-backed Core so alerts can continue when the home router loses power.

## Bill of materials

The **$28–$40 USD** target assumes commodity modules and a simple prototype enclosure, before shipping and tools. Branded breakouts, printed enclosures, and a separate Core-side radio may cost more.

| Qty | Part | Selection | Target cost |
| ---: | --- | --- | ---: |
| 1 | ESP32-C6 or ESP32-S3 | Low-quiescent-current 3.3 V board, USB programming, enough GPIO for two SPI peripherals and the dial. Use S3 for the reference pin map below. | $4–$6 |
| 1 | 2.13-inch mono e-ink display | 250 × 122 class, 3.3 V SPI breakout with partial refresh. Match the panel revision to its driver and waveform tables. | $5–$7 |
| 1 | SX1262 Sub-GHz transceiver and antenna | 868 or 915 MHz module and matched antenna for the market, with its oscillator and RF switch integrated. Expose SPI, IRQ, BUSY, and RESET. | $5–$7 |
| 1 each | DRV2605L breakout and haptic actuator | I²C driver with a compatible ERM coin motor or LRA. Match the waveform and drive limits to the actuator. | $3–$4 |
| 1 | Rotary encoder with push switch | Detented quadrature dial and knob. | $1–$2 |
| 1 | Protected 1200 mAh LiPo | Single-cell 3.7 V nominal pack, connector verified for polarity. | $4–$5 |
| 1 set | Power subsystem | USB-C single-cell charger with load sharing, a low-quiescent-current 3.3 V supply, and power switch. Omit duplicate circuitry on a battery-ready MCU board. | $3–$5 |
| 1 set | Enclosure and assembly | Nonmetal shell, lens, wire, mounts, decoupling, and a small LED with current-limiting resistor. | $3–$4 |

The radio requires a matching Core-side transceiver or gateway with its own backup power and antenna. Use the SX1262 board’s RF switch and oscillator configuration. Leave antenna clearance from shielding, metal fasteners, the battery, and the display backplane. [SX1262](https://www.semtech.com/products/wireless-rf/lora-connect/sx1262) · [Example display revision guide](https://www.waveshare.com/wiki/2.13inch_e-Paper_HAT_Manual) · [DRV2605L](https://www.ti.com/product/DRV2605L)

## Reference wiring and power

The following assignment uses exposed ESP32-S3 DevKitC-1 GPIOs. On other boards, remap and check the pins for boot, USB, flash, and PSRAM conflicts. Use a common ground and 3.3 V signals throughout.

| Interface | Pins | Connection |
| --- | --- | --- |
| Shared SPI | GPIO12 SCK, GPIO11 MOSI, GPIO13 MISO | Clock and MOSI to the display and radio. MISO from the radio. Configure settings per SPI transaction and keep the other chip select high. |
| E-ink | GPIO10 CS, GPIO14 DC, GPIO15 RESET, GPIO16 BUSY | Verify BUSY polarity and add a finite refresh timeout. |
| SX1262 | GPIO9 NSS, GPIO5 BUSY, GPIO6 DIO1, GPIO7 RESET | DIO1 is the IRQ input. Configure the chosen module’s RF switch and oscillator as documented. |
| Haptics | GPIO8 SDA, GPIO17 SCL | DRV2605L at `0x5a` with 3.3 V pull-ups. Wire the actuator across the driver’s two outputs. |
| Dial and light | GPIO1 A, GPIO2 B, GPIO4 switch, GPIO21 LED | Encoder common and switch return to GND. Debounce the switch and quadrature contacts. Use a series resistor on the LED. |

Charge the cell with a charger rated for its chemistry and charge current. Feed the rest of the circuit from the charger’s load-sharing output through a regulator sized for simultaneous radio TX, display refresh, and haptics. Use a board with a supported external 3.3 V supply connection and isolate the programmer’s power during battery tests. The cell’s full-charge voltage exceeds a 3.3 V rail. Check brownout margin with a low cell during TX and haptic operation, and confirm sleep current after removing development-board power LEDs and other always-on loads. [S3 board and power guide](https://documentation.espressif.com/api/resource/path/docs/projects/esp-dev-kits/en/latest/esp32s3/esp32-s3-devkitc-1/user_guide_v1.1.html)

## Display and dial states

| State | Screen | Haptics, LED, and dial |
| --- | --- | --- |
| **Idle room clock** | Time, selected room, battery, and current link. Update the clock with partial refresh after time sync. Mark room status stale as soon as its source becomes stale. | Turn to change room. Keep the LED dark during idle. |
| **Live alert** | Severity, room label or alias, event time, and a short permitted label. Indicate pending or confirmed acknowledgment. | Use a brief haptic/LED cue. Press to acknowledge the selected alert. Show confirmation after Core accepts the ACK and retry pending ACKs until the alert expires. |
| **Disconnect alarm** | “Core disconnected,” last verified contact, and last-known alert state. | Use a distinct haptic/LED pattern and rate-limit repeats. A dial press may silence the local cue. Core ACKs stay pending until a link returns. |

On boot, clear the retained screen or show a connecting state before presenting data. Perform a full refresh periodically based on panel guidance and observed ghosting. Limit payload detail to the zone alias and permitted alert label. Anyone holding Pebble can read its retained display.

## Sub-GHz and Wi-Fi failover

- **Enrollment.** Assign Pebble the `companion` role. Enroll on the bench over a physically authorized local connection. Bind the Wi-Fi identity and a unique radio key to the same Core and companion IDs. On Wi-Fi, the companion discovers Core via `_cunea-node._tcp` or uses a configured endpoint, then verifies the enrolled identity before accepting a heartbeat or alert. Keep radio keys in protected storage. On transfer, erase the companion’s keys. Core removes a revoked companion’s keys and permissions even when the device is unreachable.
- **Direct radio.** Use LoRa point-to-point as the long-range primary and qualify FSK as an optional local mode. Match both peers’ region, channel, modulation parameters, and power settings. Start with compact binary messages carrying version, direction, session, counter, event ID, expiry, and a minimal alert or ACK payload. Use authenticated encryption with distinct directional keys. Guarantee unique nonces and enforce replay protection across reboots through authenticated fresh sessions and monotonic counters per session. Core rejects messages from revoked devices and treats expired alerts as historical.
- **Route selection.** During the Wi-Fi prototype, use the authenticated LAN as the sole route. With RF enabled, try it first for alerts. After a missed delivery ACK and a bounded RF retry, Core may send the same event ID over Wi-Fi if reachable. Dedupe before displaying or vibrating. When a user acknowledges an alert, send the same event ID over the best confirmed route and let Core record the ACK once. Return a receipt so Pebble can distinguish a locally pending ACK from one Core accepted.
- **Loss and recovery.** Use authenticated heartbeats or recent validated traffic to track each path. Start bench trials with a disconnect threshold of three missed heartbeats on all active paths. Choose the actual heartbeat interval and retry budget from measured battery and airtime limits. Show which path recovered, refresh current alert state, and suppress cues for stale replays. Keep RF reception independent of the phone and router.
- **Bench gates.** Measure alert-to-render and ACK latency, duplicate suppression, replay rejection, battery draw, range across rooms, and behavior under interference. Cut internet, Wi-Fi, and mains separately, with Core and the radio gateway backed up. Then remove Core power and confirm that Pebble declares the disconnect. Verify regional operation and airtime before enabling field RF. Measure idle receive current before choosing deep sleep or a scheduled receive mode, since sleep trades latency for runtime.
