# Cunea Open Reference Hardware

These reference nodes use off-the-shelf components and a local Core. Use the board-specific blueprints to assemble and bench-test each design.

| Node | Reference design | CNP v0.1 role and transport |
| --- | --- | --- |
| Thingino Eye | Slim-Thingino overlay on a supported IP camera, with local video and physical pairing. | `eye`. Planned `_cunea-node._tcp` discovery and semantic event delivery. An authorized, separately protected media path carries video when enabled. |
| [mmWave + Climate Sense Puck](sense-mmwave-climate/README.md) | USB-powered ESP32-C6/S3, UART radar, I²C climate sensor, and a claim button. | `sense`. The [Arduino sketch](sense-mmwave-climate/firmware.ino) advertises `_cunea-node._tcp`, uses a button-gated maker claim, and sends bearer-authenticated climate telemetry to Core. |
| [Wi-Fi CSI Breathing & Presence Radar ($5 ESP32-C6)](sense-csi-radar/README.md) | USB-powered ESP32-C6 using on-chip Wi-Fi CSI subcarrier variance—no external radar module required. | `sense`. The [Arduino sketch](sense-csi-radar/firmware.ino) advertises `_cunea-node._tcp`, uses button-gated claiming, and posts local semantic-only presence and breathing-band telemetry to Core. |
| [Crib Tap Button ($4 ESP32-C3)](tap-button/README.md) | Battery-powered ESP32-C3 SuperMini, silent momentary switch, and deep-sleep wakeup for screen-free 3 AM gestures (check-in/pause, brown-noise toggle, partner summon). | `sense`. The [Arduino sketch](tap-button/firmware.ino) discovers Core via mDNS, claims via an 8-second hold, and posts bearer-authenticated gesture actions to Core. |
| [E-Ink Pebble Companion](pebble-eink-companion/README.md) | Battery-powered ESP32-S3, SPI e-ink display, rotary dial, haptic driver, piezo, and optional Sub-GHz radio. | `companion`. Now includes full compilable ESP32-S3 [Arduino firmware](pebble-eink-companion/firmware.ino) with CNP v0.1 claim, local Wi-Fi alert/ACK polling, disconnect alarm, and Sub-GHz failover blueprint. |

On IP, `_cunea-node._tcp` advertises the node’s info endpoint and CNP profile. Core hosts the node registry and event ingest, and can advertise an explicitly enabled AI endpoint as `_cunea-ai._tcp`. The hardened profile uses mutual TLS 1.3 with `X25519MLKEM768` and pinned Ed25519 identities. The Sense sketch implements the isolated maker profile using server-verified HTTPS and a scoped bearer token. An explicit HTTP option is available for synthetic bench data.
