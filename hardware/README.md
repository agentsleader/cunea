# Cunea Open Reference Hardware

These reference nodes use off-the-shelf components and a local Core. Use the board-specific blueprints to assemble and bench-test each design.

| Node | Reference design | CNP v0.1 role and transport |
| --- | --- | --- |
| Thingino Eye | Slim-Thingino overlay on a supported IP camera, with local video and physical pairing. | `eye`. Planned `_cunea-node._tcp` discovery and semantic event delivery. An authorized, separately protected media path carries video when enabled. |
| [mmWave + Climate Sense Puck](sense-mmwave-climate/README.md) | USB-powered ESP32-C6/S3, UART radar, I²C climate sensor, and a claim button. | `sense`. The [Arduino sketch](sense-mmwave-climate/firmware.ino) advertises `_cunea-node._tcp`, uses a button-gated maker claim, and sends bearer-authenticated climate telemetry to Core. |
| [E-Ink Pebble Companion](pebble-eink-companion/README.md) | Battery-powered e-ink display, dial, haptic driver, and Sub-GHz radio. | `companion`. The design maps local Wi-Fi and direct Sub-GHz alerts and acknowledgments to a single CNP event stream on Core. |

On IP, `_cunea-node._tcp` advertises the node’s info endpoint and CNP profile. Core hosts the node registry and event ingest, and can advertise an explicitly enabled AI endpoint as `_cunea-ai._tcp`. The hardened profile uses mutual TLS 1.3 with `X25519MLKEM768` and pinned Ed25519 identities. The Sense sketch implements the isolated maker profile using server-verified HTTPS and a scoped bearer token. An explicit HTTP option is available for synthetic bench data.
