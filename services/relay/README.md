# `@cunea/relay` — Blind E2EE P2P Signaling & Envelope Relay

A standalone, **zero-dependency** Node.js (>= 24.12) WebSocket signaling and opaque encrypted-envelope relay for peer-to-peer home nodes and remote viewer clients.

## Blind-Relay Security Model

The relay is designed to be **untrusted infrastructure** that can be self-hosted anywhere (a $0–$5/mo Fly.io machine, Docker container, or VPS) without exposing sensitive home data:

| Data | Visible to Relay? | Notes |
| --- | --- | --- |
| Live video / audio streams | **No** | Media flows P2P over WebRTC DTLS-SRTP directly between home node and client. |
| API requests, control commands, snapshots, alerts | **No** | Sealed end-to-end with **X25519 ECDH + HKDF-SHA256 + AES-256-GCM**. Relay forwards opaque `{ v, epk, iv, ct }` blobs only. |
| Node / client private keys | **No** | Private keys never leave the node or client devices. |
| Disk / database storage | **None** | Purely in-memory ephemeral routing table; restarting clears all state. |
| Routing metadata | Yes (ephemeral) | `nodeId`, `clientId`, public keys, WebRTC SDP/ICE signaling, connection IP. |

### Cryptographic Primitives (`src/crypto-envelope.ts`)

All cryptographic operations use Node.js built-in `node:crypto` and match WebCrypto (`crypto.subtle`) formats for browser interoperability:

- **Node identity authentication**: **Ed25519** challenge-response (`register_node` signs `cunea-relay-register-v1:<helloNonce>:<nodeId>`). Raw 32-byte public keys are exchanged in standard base64.
- **Client authorization**:
  - **Invite tickets** (`register_invite` + `connect_client`): Node registers `{ inviteId, tokenHash, expiresAt, maxUses }`. Client submits replay-resistant `proof = HMAC-SHA256(tokenHash, "cunea-relay-invite-v1:<helloNonce>:<nodeId>:<clientId>")`.
  - **Paired allowlist** (`allowedClientHashes` / `update_allowlist` + `connect_client`): Returning paired clients authenticate with `joinTokenHash` checked in constant time.
- **End-to-end encrypted envelopes (`e2ee`)**:
  - Ephemeral **X25519** keypair generated per message (`epk`, raw 32 bytes base64)
  - `sharedSecret = X25519(epkPrivate, recipientX25519Public)`
  - `salt = epkRaw32 || recipientX25519PublicRaw32`
  - `aesKey = HKDF-SHA256(ikm = sharedSecret, salt = salt, info = "cunea-e2ee-envelope-v1", length = 32)`
  - `AES-256-GCM` with random 12-byte `iv` and optional AAD
  - `ct = base64(ciphertext || authTag16)`

## Quickstart

### Run Locally (Node.js >= 24.12)

```bash
cd services/relay
npm start
# Health check:
curl http://127.0.0.1:4320/health
```

### One-Command Docker Self-Hosting

```bash
docker build -t cunea-relay ./services/relay && \
docker run -d --name cunea-relay \
  -p 4320:4320 \
  -e RELAY_ICE_SERVERS_JSON='[{"urls":"stun:stun.example.com:3478"}]' \
  --restart unless-stopped \
  cunea-relay
```

### Deploy on Fly.io

1. Create a minimal `fly.toml` inside `services/relay/`:

```toml
app = "my-cunea-relay"
primary_region = "iad"

[env]
  HOST = "0.0.0.0"
  PORT = "4320"
  RELAY_TRUST_PROXY = "true"

[http_service]
  internal_port = 4320
  force_https = true
  auto_stop_machines = "off"
  auto_start_machines = true
  min_machines_running = 1

  [[http_service.checks]]
    interval = "30s"
    timeout = "5s"
    method = "GET"
    path = "/health"
```

2. Deploy in one command:

```bash
cd services/relay && fly deploy
```

> Put TLS termination (Fly.io proxy, Caddy, Nginx, or Cloudflare) in front of the relay so clients connect over `wss://relay.example.com/ws`.

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in Docker/Fly.io). |
| `PORT` | `4320` | HTTP / WebSocket listen port. |
| `RELAY_ICE_SERVERS_JSON` | `[]` | JSON array of WebRTC ICE server objects (`[{ "urls": "stun:..." }]`) sent in `hello`. |
| `RELAY_MAX_CONNECTIONS` | `1000` | Global concurrent WebSocket connection cap. |
| `RELAY_MAX_CONNECTIONS_PER_IP` | `50` | Per-IP concurrent WebSocket connection cap. |
| `RELAY_MAX_PAYLOAD_BYTES` | `262144` | Maximum WebSocket message size (256 KiB). Oversized frames close with `1009`. |
| `RELAY_MAX_MESSAGES_PER_WINDOW` | `200` | Per-connection message limit per rate-limit window. |
| `RELAY_RATE_LIMIT_WINDOW_MS` | `10000` | Rate-limit window duration in milliseconds. |
| `RELAY_TRUST_PROXY` | `false` | Set to `true` behind a trusted reverse proxy to read `X-Forwarded-For`. |

## HTTP & WebSocket Endpoints

- `GET /health` -> `200 OK` JSON:
  ```json
  { "ok": true, "nodesOnline": 1, "clientsOnline": 2, "uptimeSec": 120 }
  ```
- `GET /ws` (`Upgrade: websocket`, RFC 6455):
  1. Relay sends `hello` containing `nonce`, `iceServers`, and `maxPayloadBytes`.
  2. Home node registers via `register_node` (signed with Ed25519) and optionally registers short-lived invites via `register_invite` or allowlist hashes via `update_allowlist`.
  3. Remote client connects via `connect_client` (with `inviteId` + `proof`, or `joinTokenHash`).
  4. Relay notifies both peers with `peer_joined`, forwards `signal` (WebRTC SDP offer/answer/ICE) and `e2ee` (opaque encrypted envelopes), and sends `peer_left` on disconnect.

## Development & Tests

```bash
# From repo root:
npx tsc -p services/relay/tsconfig.json --noEmit
node --test services/relay/test/*.test.ts
```
