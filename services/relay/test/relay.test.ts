import assert from "node:assert/strict";
import { createPrivateKey, randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import {
  buildNodeRegistrationChallenge,
  computeInviteProof,
  ENVELOPE_PQ_VERSION,
  generateMlKem768KeyPair,
  generateNodeIdentity,
  generateX25519KeyPair,
  hashJoinToken,
  ML_KEM_768_CIPHERTEXT_BYTES,
  ML_KEM_768_PUBLIC_KEY_BYTES,
  openEnvelope,
  openHybridPqEnvelope,
  PQ_E2EE_ALGORITHM,
  sealEnvelope,
  sealHybridPqEnvelope,
  signChallenge,
  verifyChallenge,
} from "../src/crypto-envelope.ts";
import {
  isValidEncryptedEnvelopeShape,
  type ErrorMessage,
  type HelloMessage,
  type PeerJoinedMessage,
  type PeerLeftMessage,
  type RegisteredMessage,
  type RelayE2eeMessage,
  type RelaySignalMessage,
  type RelayToPeerMessage,
} from "../src/protocol.ts";
import {
  buildRelayPairingUri,
  parseRelayPairingUri,
  PQ_E2EE_ALGORITHM as SHARED_PQ_E2EE_ALGORITHM,
} from "../../../packages/shared/src/remote-transport.ts";
import { createRelayServer, type EnvelopeForwardMeta } from "../src/server.ts";
import { connectWebSocket, encodeFrame, WS_CLOSE, WS_OPCODE, type WsConnection } from "../src/ws.ts";

/**
 * Queued JSON message reader over WsConnection so tests never miss messages
 * that arrive between awaits.
 */
class JsonWsQueue {
  private readonly ws: WsConnection;
  private readonly queue: RelayToPeerMessage[] = [];
  private readonly waiters: Array<{
    resolve: (msg: RelayToPeerMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private closedInfo: { code: number; reason: string } | null = null;
  private closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];
  public readonly rawFrames: string[] = [];

  constructor(ws: WsConnection) {
    this.ws = ws;
    ws.on("message", (data: string | Buffer, isBinary: boolean) => {
      if (isBinary || typeof data !== "string") {
        return;
      }
      this.rawFrames.push(data);
      const parsed = JSON.parse(data) as RelayToPeerMessage;
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      } else {
        this.queue.push(parsed);
      }
    });
    ws.on("close", (code: number, reason: string) => {
      this.closedInfo = { code, reason };
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift()!;
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`WebSocket closed (${code}: ${reason}) before expected message arrived`));
      }
      while (this.closeWaiters.length > 0) {
        const resolve = this.closeWaiters.shift()!;
        resolve(this.closedInfo);
      }
    });
  }

  next(timeoutMs = 3000): Promise<RelayToPeerMessage> {
    const existing = this.queue.shift();
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    if (this.closedInfo !== null) {
      return Promise.reject(new Error(`WebSocket already closed (${this.closedInfo.code})`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.waiters.push({ resolve, reject, timer });
    });
  }

  waitClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    if (this.closedInfo !== null) {
      return Promise.resolve(this.closedInfo);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.closeWaiters.indexOf(resolve);
        if (idx >= 0) {
          this.closeWaiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for WebSocket close after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  send(msg: unknown): void {
    this.ws.sendJson(msg);
  }

  close(code?: number, reason?: string): void {
    this.ws.close(code, reason);
  }

  get socket(): WsConnection {
    return this.ws;
  }
}

async function openPeer(wsUrl: string, maxPayloadBytes?: number): Promise<{ peer: JsonWsQueue; hello: HelloMessage }> {
  const ws = await connectWebSocket(wsUrl, { maxPayloadBytes });
  const peer = new JsonWsQueue(ws);
  const first = await peer.next();
  assert.equal(first.type, "hello");
  return { peer, hello: first };
}

describe("crypto-envelope primitives", () => {
  it("generates Ed25519 + X25519 identity, signs/verifies challenges, and seals/opens E2EE envelopes", () => {
    const node = generateNodeIdentity();
    assert.match(node.nodeId, /^nd_[a-f0-9]{24}$/);
    assert.equal(Buffer.from(node.ed25519PublicKeyB64, "base64").length, 32);
    assert.equal(Buffer.from(node.x25519PublicKeyB64, "base64").length, 32);

    const challenge = buildNodeRegistrationChallenge("deadbeef", node.nodeId);
    const sig = signChallenge(challenge, node.ed25519PrivateKeyPem);
    assert.equal(verifyChallenge(challenge, sig, node.ed25519PublicKeyB64), true);
    assert.equal(verifyChallenge(`${challenge}-tampered`, sig, node.ed25519PublicKeyB64), false);

    const otherNode = generateNodeIdentity();
    assert.equal(verifyChallenge(challenge, sig, otherNode.ed25519PublicKeyB64), false);

    const plaintext = Buffer.from(JSON.stringify({ reading: "nursery-sensor-reading", bpm: 24 }), "utf8");
    const aad = "req-123";
    const envelope = sealEnvelope(plaintext, node.x25519PublicKeyB64, aad);
    assert.equal(envelope.v, 1);
    assert.equal(Buffer.from(envelope.epk, "base64").length, 32);
    assert.equal(Buffer.from(envelope.iv, "base64").length, 12);

    const decrypted = openEnvelope(envelope, node.x25519PrivateKeyPem, aad);
    assert.deepEqual(decrypted, plaintext);

    // Tampered ciphertext must throw.
    const ctBytes = Buffer.from(envelope.ct, "base64");
    ctBytes[0] ^= 0xff;
    assert.throws(() => openEnvelope({ ...envelope, ct: ctBytes.toString("base64") }, node.x25519PrivateKeyPem, aad));

    // Tampered IV must throw.
    const ivBytes = Buffer.from(envelope.iv, "base64");
    ivBytes[0] ^= 0x01;
    assert.throws(() => openEnvelope({ ...envelope, iv: ivBytes.toString("base64") }, node.x25519PrivateKeyPem, aad));

    // Wrong AAD must throw.
    assert.throws(() => openEnvelope(envelope, node.x25519PrivateKeyPem, "wrong-aad"));

    // Wrong recipient private key must throw.
    assert.throws(() => openEnvelope(envelope, otherNode.x25519PrivateKeyPem, aad));
  });

  it("interoperates directly with standard WebCrypto (crypto.subtle X25519 + HKDF-SHA256 + AES-256-GCM)", async () => {
    const recipient = generateNodeIdentity();
    const plaintext = new TextEncoder().encode("browser-to-node-e2ee-payload");
    const aad = new TextEncoder().encode("req-webcrypto-1");

    // Simulate a browser client encrypting to the Node recipient using WebCrypto APIs only
    const ephemeral = (await globalThis.crypto.subtle.generateKey("X25519", true, ["deriveBits"])) as CryptoKeyPair;
    const epkRaw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", ephemeral.publicKey));
    const recipientRaw = Uint8Array.from(Buffer.from(recipient.x25519PublicKeyB64, "base64"));

    const recipientWebCryptoPub = await globalThis.crypto.subtle.importKey("raw", recipientRaw, "X25519", false, []);
    const sharedBits = await globalThis.crypto.subtle.deriveBits(
      { name: "X25519", public: recipientWebCryptoPub },
      ephemeral.privateKey,
      256,
    );

    const salt = new Uint8Array(epkRaw.length + recipientRaw.length);
    salt.set(epkRaw, 0);
    salt.set(recipientRaw, epkRaw.length);

    const hkdfKey = await globalThis.crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
    const aesKey = await globalThis.crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: new TextEncoder().encode("cunea-e2ee-envelope-v1"),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    );

    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ctBuf = await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, aesKey, plaintext);

    const browserEnvelope = {
      v: 1 as const,
      epk: Buffer.from(epkRaw).toString("base64"),
      iv: Buffer.from(iv).toString("base64"),
      ct: Buffer.from(ctBuf).toString("base64"),
    };

    const opened = openEnvelope(browserEnvelope, recipient.x25519PrivateKeyPem, aad);
    assert.deepEqual(new Uint8Array(opened), plaintext);
  });

  it("generates ML-KEM-768 keypairs, seals/opens v2 hybrid PQ envelopes, and rejects tampering or wrong keys", () => {
    const pqKeys = generateMlKem768KeyPair();
    assert.equal(Buffer.from(pqKeys.publicKeyB64, "base64").length, ML_KEM_768_PUBLIC_KEY_BYTES);
    assert.equal(createPrivateKey(pqKeys.privateKeyPem).asymmetricKeyType, "ml-kem-768");

    const recipient = generateNodeIdentity();
    const other = generateNodeIdentity();
    assert.equal(Buffer.from(recipient.mlKem768PublicKeyB64, "base64").length, ML_KEM_768_PUBLIC_KEY_BYTES);
    assert.equal(createPrivateKey(recipient.mlKem768PrivateKeyPem).asymmetricKeyType, "ml-kem-768");
    assert.equal(PQ_E2EE_ALGORITHM, SHARED_PQ_E2EE_ALGORITHM);

    const plaintext = Buffer.from(JSON.stringify({ reading: "nursery-pq-sensor", bpm: 22 }), "utf8");
    const aad = "req-pq-456";
    const envelope = sealHybridPqEnvelope(
      plaintext,
      recipient.x25519PublicKeyB64,
      recipient.mlKem768PublicKeyB64,
      aad,
    );

    assert.equal(envelope.v, ENVELOPE_PQ_VERSION);
    assert.equal(envelope.alg, PQ_E2EE_ALGORITHM);
    assert.equal(Buffer.from(envelope.epk, "base64").length, 32);
    assert.equal(Buffer.from(envelope.pqCt, "base64").length, ML_KEM_768_CIPHERTEXT_BYTES);
    assert.equal(Buffer.from(envelope.iv, "base64").length, 12);
    assert.ok(Buffer.from(envelope.ct, "base64").length >= 16);
    assert.equal(isValidEncryptedEnvelopeShape(envelope), true);

    const decrypted = openHybridPqEnvelope(
      envelope,
      recipient.x25519PrivateKeyPem,
      recipient.mlKem768PrivateKeyPem,
      aad,
    );
    assert.deepEqual(decrypted, plaintext);

    // Roundtrip without AAD and with base64url-encoded public keys/fields
    const x25519B64Url = Buffer.from(recipient.x25519PublicKeyB64, "base64").toString("base64url");
    const mlKemB64Url = Buffer.from(recipient.mlKem768PublicKeyB64, "base64").toString("base64url");
    const noAadEnvelope = sealHybridPqEnvelope("pq-no-aad-payload", x25519B64Url, mlKemB64Url);
    const b64UrlEnvelope = {
      v: 2 as const,
      alg: PQ_E2EE_ALGORITHM,
      epk: Buffer.from(noAadEnvelope.epk, "base64").toString("base64url"),
      pqCt: Buffer.from(noAadEnvelope.pqCt, "base64").toString("base64url"),
      iv: Buffer.from(noAadEnvelope.iv, "base64").toString("base64url"),
      ct: Buffer.from(noAadEnvelope.ct, "base64").toString("base64url"),
    };
    assert.equal(isValidEncryptedEnvelopeShape(b64UrlEnvelope), true);
    assert.equal(
      openHybridPqEnvelope(b64UrlEnvelope, recipient.x25519PrivateKeyPem, recipient.mlKem768PrivateKeyPem).toString("utf8"),
      "pq-no-aad-payload",
    );

    // Tampered pqCt must throw
    const badPqCt = Buffer.from(envelope.pqCt, "base64");
    badPqCt[0] ^= 0x01;
    assert.throws(() =>
      openHybridPqEnvelope(
        { ...envelope, pqCt: badPqCt.toString("base64") },
        recipient.x25519PrivateKeyPem,
        recipient.mlKem768PrivateKeyPem,
        aad,
      ),
    );

    // Tampered epk must throw
    const badEpk = Buffer.from(envelope.epk, "base64");
    badEpk[0] ^= 0x01;
    assert.throws(() =>
      openHybridPqEnvelope(
        { ...envelope, epk: badEpk.toString("base64") },
        recipient.x25519PrivateKeyPem,
        recipient.mlKem768PrivateKeyPem,
        aad,
      ),
    );

    // Tampered IV must throw
    const badIv = Buffer.from(envelope.iv, "base64");
    badIv[0] ^= 0x01;
    assert.throws(() =>
      openHybridPqEnvelope(
        { ...envelope, iv: badIv.toString("base64") },
        recipient.x25519PrivateKeyPem,
        recipient.mlKem768PrivateKeyPem,
        aad,
      ),
    );

    // Tampered ciphertext and auth tag must throw
    const badCt = Buffer.from(envelope.ct, "base64");
    badCt[0] ^= 0xff;
    assert.throws(() =>
      openHybridPqEnvelope(
        { ...envelope, ct: badCt.toString("base64") },
        recipient.x25519PrivateKeyPem,
        recipient.mlKem768PrivateKeyPem,
        aad,
      ),
    );
    const badTag = Buffer.from(envelope.ct, "base64");
    badTag[badTag.length - 1] ^= 0x80;
    assert.throws(() =>
      openHybridPqEnvelope(
        { ...envelope, ct: badTag.toString("base64") },
        recipient.x25519PrivateKeyPem,
        recipient.mlKem768PrivateKeyPem,
        aad,
      ),
    );

    // Wrong or missing AAD must throw
    assert.throws(() =>
      openHybridPqEnvelope(envelope, recipient.x25519PrivateKeyPem, recipient.mlKem768PrivateKeyPem, "wrong-aad"),
    );
    assert.throws(() =>
      openHybridPqEnvelope(envelope, recipient.x25519PrivateKeyPem, recipient.mlKem768PrivateKeyPem),
    );

    // Wrong X25519 key (with correct ML-KEM-768 key) must throw
    assert.throws(() =>
      openHybridPqEnvelope(envelope, other.x25519PrivateKeyPem, recipient.mlKem768PrivateKeyPem, aad),
    );

    // Wrong ML-KEM-768 key (with correct X25519 key) must throw
    assert.throws(() =>
      openHybridPqEnvelope(envelope, recipient.x25519PrivateKeyPem, other.mlKem768PrivateKeyPem, aad),
    );

    // Envelope shape validator rejects invalid v2 envelopes and oversized/extra fields
    assert.equal(isValidEncryptedEnvelopeShape({ ...envelope, alg: "invalid-alg" }), false);
    assert.equal(
      isValidEncryptedEnvelopeShape({ ...envelope, pqCt: Buffer.alloc(1087).toString("base64") }),
      false,
    );
    assert.equal(
      isValidEncryptedEnvelopeShape({ ...envelope, ct: Buffer.alloc(15).toString("base64") }),
      false,
    );
    assert.equal(
      isValidEncryptedEnvelopeShape({ ...envelope, extra: "x".repeat(4096) }),
      false,
    );

    // Shared pairing URI supports optional pqpk while remaining backwards-compatible without it
    const nodeHexId = "0123456789abcdef";
    const inviteId = "inv_pq_test_01";
    const joinSecret = randomBytes(16).toString("hex");
    const uriWithoutPq = buildRelayPairingUri({
      scheme: "cunea-relay",
      relayUrl: "wss://relay.example/ws",
      nodeId: nodeHexId,
      nodeX25519PublicKey: x25519B64Url,
      inviteId,
      joinSecret,
    });
    const parsedWithoutPq = parseRelayPairingUri(uriWithoutPq);
    assert.ok(parsedWithoutPq);
    assert.equal("nodeMlKem768PublicKey" in parsedWithoutPq, false);

    const uriWithPq = buildRelayPairingUri({
      scheme: "cunea-relay",
      relayUrl: "wss://relay.example/ws",
      nodeId: nodeHexId,
      nodeX25519PublicKey: x25519B64Url,
      nodeMlKem768PublicKey: mlKemB64Url,
      inviteId,
      joinSecret,
    });
    assert.ok(uriWithPq.includes(`pqpk=${mlKemB64Url}`));
    const parsedWithPq = parseRelayPairingUri(uriWithPq);
    assert.deepEqual(parsedWithPq, {
      scheme: "cunea-relay",
      relayUrl: "wss://relay.example/ws",
      nodeId: nodeHexId,
      nodeX25519PublicKey: x25519B64Url,
      nodeMlKem768PublicKey: mlKemB64Url,
      inviteId,
      joinSecret,
    });

    // Reject malformed, truncated, non-canonical, or duplicate pqpk
    assert.equal(parseRelayPairingUri(`${uriWithoutPq}&pqpk=short`), null);
    assert.equal(parseRelayPairingUri(`${uriWithoutPq}&pqpk=${"A".repeat(1578)}B`), null);
    assert.equal(parseRelayPairingUri(`${uriWithPq}&pqpk=${mlKemB64Url}`), null);
    assert.throws(
      () =>
        buildRelayPairingUri({
          scheme: "cunea-relay",
          relayUrl: "wss://relay.example/ws",
          nodeId: nodeHexId,
          nodeX25519PublicKey: x25519B64Url,
          nodeMlKem768PublicKey: "invalid-pqpk",
          inviteId,
          joinSecret,
        }),
      TypeError,
    );
  });
});

describe("cunea blind E2EE relay server", () => {
  it("serves /health stats and returns 404 on unknown HTTP paths", async () => {
    const relay = createRelayServer({
      host: "127.0.0.1",
      port: 0,
      iceServers: [{ urls: "stun:stun.example.com:3478" }],
    });
    const info = await relay.listen();

    try {
      const healthRes = await fetch(`${info.url}/health`);
      assert.equal(healthRes.status, 200);
      const body = (await healthRes.json()) as { ok: boolean; nodesOnline: number; clientsOnline: number; uptimeSec: number };
      assert.equal(body.ok, true);
      assert.equal(body.nodesOnline, 0);
      assert.equal(body.clientsOnline, 0);
      assert.equal(typeof body.uptimeSec, "number");
      assert.ok(body.uptimeSec >= 0);

      const notFoundRes = await fetch(`${info.url}/unknown`);
      assert.equal(notFoundRes.status, 404);
    } finally {
      await relay.close();
    }
  });

  it("registers node with valid Ed25519 signature, rejects forged signature and nodeId hijack", async () => {
    const relay = createRelayServer({
      host: "127.0.0.1",
      port: 0,
      iceServers: [{ urls: "stun:192.0.2.10:3478" }],
    });
    const info = await relay.listen();

    try {
      const identity = generateNodeIdentity();

      // 1. Forged signature rejected
      const badAttempt = await openPeer(info.wsUrl);
      assert.deepEqual(badAttempt.hello.iceServers, [{ urls: "stun:192.0.2.10:3478" }]);
      const attacker = generateNodeIdentity();
      const forgedSig = signChallenge(
        buildNodeRegistrationChallenge(badAttempt.hello.nonce, identity.nodeId),
        attacker.ed25519PrivateKeyPem,
      );
      badAttempt.peer.send({
        type: "register_node",
        nodeId: identity.nodeId,
        ed25519PublicKey: identity.ed25519PublicKeyB64,
        x25519PublicKey: identity.x25519PublicKeyB64,
        signature: forgedSig,
      });
      const errMsg = (await badAttempt.peer.next()) as ErrorMessage;
      assert.equal(errMsg.type, "error");
      assert.equal(errMsg.code, "INVALID_SIGNATURE");
      assert.equal(errMsg.fatal, true);
      const badClose = await badAttempt.peer.waitClose();
      assert.equal(badClose.code, WS_CLOSE.POLICY_VIOLATION);

      // 2. Valid Ed25519 signature succeeds
      const goodNode = await openPeer(info.wsUrl);
      const validSig = signChallenge(
        buildNodeRegistrationChallenge(goodNode.hello.nonce, identity.nodeId),
        identity.ed25519PrivateKeyPem,
      );
      goodNode.peer.send({
        type: "register_node",
        nodeId: identity.nodeId,
        ed25519PublicKey: identity.ed25519PublicKeyB64,
        x25519PublicKey: identity.x25519PublicKeyB64,
        signature: validSig,
      });
      const regMsg = (await goodNode.peer.next()) as RegisteredMessage;
      assert.equal(regMsg.type, "registered");
      assert.equal(regMsg.role, "node");
      assert.equal(regMsg.nodeId, identity.nodeId);

      const health = (await (await fetch(`${info.url}/health`)).json()) as { nodesOnline: number };
      assert.equal(health.nodesOnline, 1);

      // 3. Different keypair attempting to hijack active nodeId is rejected
      const hijack = await openPeer(info.wsUrl);
      const hijackSig = signChallenge(
        buildNodeRegistrationChallenge(hijack.hello.nonce, identity.nodeId),
        attacker.ed25519PrivateKeyPem,
      );
      hijack.peer.send({
        type: "register_node",
        nodeId: identity.nodeId,
        ed25519PublicKey: attacker.ed25519PublicKeyB64,
        x25519PublicKey: attacker.x25519PublicKeyB64,
        signature: hijackSig,
      });
      const hijackErr = (await hijack.peer.next()) as ErrorMessage;
      assert.equal(hijackErr.type, "error");
      assert.equal(hijackErr.code, "NODE_ID_CONFLICT");
      await hijack.peer.waitClose();

      goodNode.peer.close();
      await goodNode.peer.waitClose();
    } finally {
      await relay.close();
    }
  });

  it("enforces invite ticket & allowlist client auth, forwards WebRTC signaling and blind E2EE envelopes, and cleans up on disconnect", async () => {
    const forwardedMeta: EnvelopeForwardMeta[] = [];
    const relay = createRelayServer({
      host: "127.0.0.1",
      port: 0,
      onEnvelopeForwarded: (meta) => forwardedMeta.push(meta),
    });
    const info = await relay.listen();

    try {
      const nodeIdentity = generateNodeIdentity();
      const allowlistedSecretHash = hashJoinToken("paired-device-secret-token");

      // Register home node with pre-authorized allowlist hash
      const { peer: nodePeer, hello: nodeHello } = await openPeer(info.wsUrl);
      nodePeer.send({
        type: "register_node",
        nodeId: nodeIdentity.nodeId,
        ed25519PublicKey: nodeIdentity.ed25519PublicKeyB64,
        x25519PublicKey: nodeIdentity.x25519PublicKeyB64,
        signature: signChallenge(
          buildNodeRegistrationChallenge(nodeHello.nonce, nodeIdentity.nodeId),
          nodeIdentity.ed25519PrivateKeyPem,
        ),
        allowedClientHashes: [allowlistedSecretHash],
      });
      const nodeReg = await nodePeer.next();
      assert.equal(nodeReg.type, "registered");

      // Register a single-use invite ticket on the relay
      const inviteTokenHash = hashJoinToken("one-time-invite-secret");
      nodePeer.send({
        type: "register_invite",
        inviteId: "inv_001",
        tokenHash: inviteTokenHash,
        maxUses: 1,
      });
      const invAck = await nodePeer.next();
      assert.equal(invAck.type, "invite_registered");
      assert.equal(invAck.inviteId, "inv_001");

      // Unauthorized client with wrong proof is rejected
      const clientAKeys = generateX25519KeyPair();
      const unauth = await openPeer(info.wsUrl);
      unauth.peer.send({
        type: "connect_client",
        nodeId: nodeIdentity.nodeId,
        clientId: "client-unauth",
        clientX25519PublicKey: clientAKeys.publicKeyB64,
        inviteId: "inv_001",
        proof: computeInviteProof(hashJoinToken("wrong-secret"), unauth.hello.nonce, nodeIdentity.nodeId, "client-unauth"),
      });
      const unauthErr = (await unauth.peer.next()) as ErrorMessage;
      assert.equal(unauthErr.type, "error");
      assert.equal(unauthErr.code, "UNAUTHORIZED");
      await unauth.peer.waitClose();

      // Authorized client A joins using inviteId + HMAC proof
      const { peer: clientAPeer, hello: clientAHello } = await openPeer(info.wsUrl);
      clientAPeer.send({
        type: "connect_client",
        nodeId: nodeIdentity.nodeId,
        clientId: "client-alpha",
        clientX25519PublicKey: clientAKeys.publicKeyB64,
        inviteId: "inv_001",
        proof: computeInviteProof(inviteTokenHash, clientAHello.nonce, nodeIdentity.nodeId, "client-alpha"),
      });

      const clientAReg = (await clientAPeer.next()) as RegisteredMessage;
      assert.equal(clientAReg.type, "registered");
      assert.equal(clientAReg.role, "client");
      assert.equal(clientAReg.nodeX25519PublicKey, nodeIdentity.x25519PublicKeyB64);

      const clientAPeerJoined = (await clientAPeer.next()) as PeerJoinedMessage;
      assert.equal(clientAPeerJoined.type, "peer_joined");
      assert.equal(clientAPeerJoined.role, "node");
      assert.equal(clientAPeerJoined.peerId, nodeIdentity.nodeId);

      const nodeSawClientA = (await nodePeer.next()) as PeerJoinedMessage;
      assert.equal(nodeSawClientA.type, "peer_joined");
      assert.equal(nodeSawClientA.role, "client");
      assert.equal(nodeSawClientA.peerId, "client-alpha");
      assert.equal(nodeSawClientA.x25519PublicKey, clientAKeys.publicKeyB64);
      assert.equal(nodeSawClientA.inviteId, "inv_001");

      // Reusing exhausted single-use invite fails
      const reuseAttempt = await openPeer(info.wsUrl);
      reuseAttempt.peer.send({
        type: "connect_client",
        nodeId: nodeIdentity.nodeId,
        clientId: "client-reuse",
        clientX25519PublicKey: generateX25519KeyPair().publicKeyB64,
        inviteId: "inv_001",
        proof: computeInviteProof(inviteTokenHash, reuseAttempt.hello.nonce, nodeIdentity.nodeId, "client-reuse"),
      });
      const reuseErr = (await reuseAttempt.peer.next()) as ErrorMessage;
      assert.equal(reuseErr.type, "error");
      assert.equal(reuseErr.code, "UNAUTHORIZED");
      await reuseAttempt.peer.waitClose();

      // Client B joins using pre-authorized allowlist joinTokenHash
      const clientBKeys = generateX25519KeyPair();
      const { peer: clientBPeer } = await openPeer(info.wsUrl);
      clientBPeer.send({
        type: "connect_client",
        nodeId: nodeIdentity.nodeId,
        clientId: "client-beta",
        clientX25519PublicKey: clientBKeys.publicKeyB64,
        joinTokenHash: allowlistedSecretHash,
      });
      assert.equal((await clientBPeer.next()).type, "registered");
      assert.equal((await clientBPeer.next()).type, "peer_joined");
      assert.equal((await nodePeer.next()).type, "peer_joined");

      // Verify /health shows 1 node and 2 clients online
      const midHealth = (await (await fetch(`${info.url}/health`)).json()) as {
        nodesOnline: number;
        clientsOnline: number;
      };
      assert.equal(midHealth.nodesOnline, 1);
      assert.equal(midHealth.clientsOnline, 2);

      // Client A cannot signal Client B (strict isolation)
      clientAPeer.send({
        type: "signal",
        to: "client-beta",
        signalType: "offer",
        payload: { sdp: "v=0..." },
      });
      const forbiddenErr = (await clientAPeer.next()) as ErrorMessage;
      assert.equal(forbiddenErr.type, "error");
      assert.equal(forbiddenErr.code, "FORBIDDEN");

      // WebRTC signaling roundtrip: SDP offer, SDP answer, ICE candidates
      const sdpOffer = { type: "offer", sdp: "v=0\r\no=- 12345 2 IN IP4 192.0.2.1\r\n" };
      clientAPeer.send({
        type: "signal",
        to: nodeIdentity.nodeId,
        signalType: "offer",
        payload: sdpOffer,
      });
      const forwardedOffer = (await nodePeer.next()) as RelaySignalMessage;
      assert.equal(forwardedOffer.type, "signal");
      assert.equal(forwardedOffer.from, "client-alpha");
      assert.equal(forwardedOffer.to, nodeIdentity.nodeId);
      assert.equal(forwardedOffer.signalType, "offer");
      assert.deepEqual(forwardedOffer.payload, sdpOffer);

      const sdpAnswer = { type: "answer", sdp: "v=0\r\no=- 67890 2 IN IP4 192.0.2.2\r\n" };
      nodePeer.send({
        type: "signal",
        to: "client-alpha",
        signalType: "answer",
        payload: sdpAnswer,
      });
      const forwardedAnswer = (await clientAPeer.next()) as RelaySignalMessage;
      assert.equal(forwardedAnswer.type, "signal");
      assert.equal(forwardedAnswer.from, nodeIdentity.nodeId);
      assert.equal(forwardedAnswer.signalType, "answer");
      assert.deepEqual(forwardedAnswer.payload, sdpAnswer);

      const iceCandidate = { candidate: "candidate:1 1 UDP 2122252543 192.0.2.1 54321 typ host", sdpMid: "0" };
      clientAPeer.send({
        type: "signal",
        to: nodeIdentity.nodeId,
        signalType: "ice",
        payload: iceCandidate,
      });
      const forwardedIce = (await nodePeer.next()) as RelaySignalMessage;
      assert.equal(forwardedIce.type, "signal");
      assert.equal(forwardedIce.signalType, "ice");
      assert.deepEqual(forwardedIce.payload, iceCandidate);

      // Opaque E2EE API envelope roundtrip (client -> relay -> node -> relay -> client)
      const requestMarker = "SENSITIVE_NURSERY_PTZ_COMMAND_42";
      const requestPayload = JSON.stringify({ method: "POST", path: "/api/ptz", note: requestMarker });
      const reqEnvelope = sealEnvelope(requestPayload, nodeIdentity.x25519PublicKeyB64, "req_01");

      clientAPeer.send({
        type: "e2ee",
        to: nodeIdentity.nodeId,
        requestId: "req_01",
        envelope: reqEnvelope,
      });

      const nodeGotE2ee = (await nodePeer.next()) as RelayE2eeMessage;
      assert.equal(nodeGotE2ee.type, "e2ee");
      assert.equal(nodeGotE2ee.from, "client-alpha");
      assert.equal(nodeGotE2ee.requestId, "req_01");

      // Blindness check: zero plaintext leaked on raw wire frames
      const lastRawOnNode = nodePeer.rawFrames[nodePeer.rawFrames.length - 1] ?? "";
      assert.equal(lastRawOnNode.includes(requestMarker), false);
      assert.equal(lastRawOnNode.includes("/api/ptz"), false);

      // Node decrypts request with its X25519 private key
      const openedReq = openEnvelope(nodeGotE2ee.envelope, nodeIdentity.x25519PrivateKeyPem, "req_01").toString("utf8");
      assert.equal(openedReq, requestPayload);

      // Tampering with the forwarded envelope fails decryption
      const tamperedCt = Buffer.from(nodeGotE2ee.envelope.ct, "base64");
      tamperedCt[tamperedCt.length - 1] ^= 0x80;
      assert.throws(() =>
        openEnvelope(
          { ...nodeGotE2ee.envelope, ct: tamperedCt.toString("base64") },
          nodeIdentity.x25519PrivateKeyPem,
          "req_01",
        ),
      );

      // Node seals response back to Client A's X25519 public key
      const responseMarker = "PRIVATE_BREATHING_TELEMETRY_99";
      const responsePayload = JSON.stringify({ ok: true, telemetry: responseMarker });
      const resEnvelope = sealEnvelope(responsePayload, clientAKeys.publicKeyB64, "req_01");

      nodePeer.send({
        type: "e2ee",
        to: "client-alpha",
        requestId: "req_01",
        envelope: resEnvelope,
      });

      const clientGotE2ee = (await clientAPeer.next()) as RelayE2eeMessage;
      assert.equal(clientGotE2ee.type, "e2ee");
      assert.equal(clientGotE2ee.from, nodeIdentity.nodeId);
      assert.equal(clientGotE2ee.requestId, "req_01");

      const lastRawOnClient = clientAPeer.rawFrames[clientAPeer.rawFrames.length - 1] ?? "";
      assert.equal(lastRawOnClient.includes(responseMarker), false);

      const openedRes = openEnvelope(clientGotE2ee.envelope, clientAKeys.privateKeyPem, "req_01").toString("utf8");
      assert.equal(openedRes, responsePayload);

      assert.equal(forwardedMeta.length, 2);
      assert.equal(forwardedMeta[0]?.from, "client-alpha");
      assert.equal(forwardedMeta[1]?.from, nodeIdentity.nodeId);

      // Client A disconnects -> node receives peer_left and clientsOnline drops to 1
      clientAPeer.close(WS_CLOSE.NORMAL, "bye");
      await clientAPeer.waitClose();
      const leftMsg = (await nodePeer.next()) as PeerLeftMessage;
      assert.equal(leftMsg.type, "peer_left");
      assert.equal(leftMsg.role, "client");
      assert.equal(leftMsg.peerId, "client-alpha");

      const afterClientDisconnect = (await (await fetch(`${info.url}/health`)).json()) as {
        nodesOnline: number;
        clientsOnline: number;
      };
      assert.equal(afterClientDisconnect.nodesOnline, 1);
      assert.equal(afterClientDisconnect.clientsOnline, 1);

      // Node disconnects -> Client B receives peer_left and is closed cleanly
      nodePeer.close(WS_CLOSE.NORMAL, "shutting down");
      await nodePeer.waitClose();
      const nodeLeftForB = (await clientBPeer.next()) as PeerLeftMessage;
      assert.equal(nodeLeftForB.type, "peer_left");
      assert.equal(nodeLeftForB.role, "node");
      assert.equal(nodeLeftForB.peerId, nodeIdentity.nodeId);
      await clientBPeer.waitClose();

      const finalHealth = (await (await fetch(`${info.url}/health`)).json()) as {
        nodesOnline: number;
        clientsOnline: number;
      };
      assert.equal(finalHealth.nodesOnline, 0);
      assert.equal(finalHealth.clientsOnline, 0);
    } finally {
      await relay.close();
    }
  });

  it("rejects oversized WebSocket frames, unmasked client frames, and enforces rate limiting", async () => {
    const relay = createRelayServer({
      host: "127.0.0.1",
      port: 0,
      maxPayloadBytes: 1024,
      maxMessagesPerWindow: 3,
      rateLimitWindowMs: 10_000,
    });
    const info = await relay.listen();

    try {
      // 1. Oversized frame (> 1024 bytes) rejected with 1009 MESSAGE_TOO_BIG
      const oversized = await openPeer(info.wsUrl, 64 * 1024);
      oversized.peer.socket.sendText("x".repeat(2048));
      const oversizedClose = await oversized.peer.waitClose();
      assert.equal(oversizedClose.code, WS_CLOSE.MESSAGE_TOO_BIG);

      // 2. Unmasked client frame rejected with 1002 PROTOCOL_ERROR
      const unmasked = await openPeer(info.wsUrl);
      const unmaskedFrame = encodeFrame(WS_OPCODE.TEXT, Buffer.from('{"type":"noop"}', "utf8"), false);
      unmasked.peer.socket.sendRaw(unmaskedFrame);
      const unmaskedClose = await unmasked.peer.waitClose();
      assert.equal(unmaskedClose.code, WS_CLOSE.PROTOCOL_ERROR);

      // 3. Ping/pong heartbeat roundtrip works
      const pingPeer = await openPeer(info.wsUrl);
      const pongPayload = await new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for pong")), 2000);
        timer.unref();
        pingPeer.peer.socket.once("pong", (buf: Buffer) => {
          clearTimeout(timer);
          resolve(buf);
        });
        pingPeer.peer.socket.sendPing(Buffer.from("hb-1", "utf8"));
      });
      assert.equal(pongPayload.toString("utf8"), "hb-1");
      pingPeer.peer.close();
      await pingPeer.peer.waitClose();

      // 4. Message rate limit enforced (> 3 messages within window)
      const spammer = await openPeer(info.wsUrl);
      for (let i = 0; i < 4; i += 1) {
        spammer.peer.send({ type: "revoke_invite", inviteId: `inv_${i}` });
      }
      const receivedErrors: ErrorMessage[] = [];
      for (let i = 0; i < 4; i += 1) {
        const msg = (await spammer.peer.next()) as ErrorMessage;
        assert.equal(msg.type, "error");
        receivedErrors.push(msg);
      }
      assert.equal(receivedErrors[3]?.code, "RATE_LIMITED");
      assert.equal(receivedErrors[3]?.fatal, true);
      const rateLimitClose = await spammer.peer.waitClose();
      assert.equal(rateLimitClose.code, WS_CLOSE.POLICY_VIOLATION);
    } finally {
      await relay.close();
    }
  });

  it("supports revoke_invite, update_allowlist, and enforces maxConnectionsPerIp", async () => {
    const relay = createRelayServer({
      host: "127.0.0.1",
      port: 0,
      maxConnectionsPerIp: 2,
    });
    const info = await relay.listen();

    try {
      const nodeIdentity = generateNodeIdentity();
      const { peer: nodePeer, hello: nodeHello } = await openPeer(info.wsUrl);
      nodePeer.send({
        type: "register_node",
        nodeId: nodeIdentity.nodeId,
        ed25519PublicKey: nodeIdentity.ed25519PublicKeyB64,
        x25519PublicKey: nodeIdentity.x25519PublicKeyB64,
        signature: signChallenge(
          buildNodeRegistrationChallenge(nodeHello.nonce, nodeIdentity.nodeId),
          nodeIdentity.ed25519PrivateKeyPem,
        ),
      });
      assert.equal((await nodePeer.next()).type, "registered");

      // Register and then revoke an invite
      const inviteHash = hashJoinToken("revoked-invite-secret");
      nodePeer.send({ type: "register_invite", inviteId: "inv_rev", tokenHash: inviteHash, maxUses: 5 });
      assert.equal((await nodePeer.next()).type, "invite_registered");

      nodePeer.send({ type: "revoke_invite", inviteId: "inv_rev" });
      const revAck = await nodePeer.next();
      assert.equal(revAck.type, "invite_revoked");

      // Revoked invite must be rejected
      const attempt = await openPeer(info.wsUrl);
      attempt.peer.send({
        type: "connect_client",
        nodeId: nodeIdentity.nodeId,
        clientId: "client-rev",
        clientX25519PublicKey: generateX25519KeyPair().publicKeyB64,
        inviteId: "inv_rev",
        proof: computeInviteProof(inviteHash, attempt.hello.nonce, nodeIdentity.nodeId, "client-rev"),
      });
      const revErr = (await attempt.peer.next()) as ErrorMessage;
      assert.equal(revErr.code, "UNAUTHORIZED");
      await attempt.peer.waitClose();

      // Dynamically add a client hash via update_allowlist
      const newHash = hashJoinToken("dynamic-allowlist-token");
      nodePeer.send({ type: "update_allowlist", allowedClientHashes: [newHash] });
      const allowAck = await nodePeer.next();
      assert.equal(allowAck.type, "allowlist_updated");

      const { peer: allowedClient } = await openPeer(info.wsUrl);
      allowedClient.send({
        type: "connect_client",
        nodeId: nodeIdentity.nodeId,
        clientId: "client-dynamic",
        clientX25519PublicKey: generateX25519KeyPair().publicKeyB64,
        joinTokenHash: newHash,
      });
      assert.equal((await allowedClient.next()).type, "registered");
      assert.equal((await allowedClient.next()).type, "peer_joined");
      assert.equal((await nodePeer.next()).type, "peer_joined");

      // 3rd simultaneous connection from 127.0.0.1 rejected with HTTP 429
      await assert.rejects(() => connectWebSocket(info.wsUrl), /HTTP 429/);

      allowedClient.close();
      await allowedClient.waitClose();
      nodePeer.close();
      await nodePeer.waitClose();
    } finally {
      await relay.close();
    }
  });

  it("blindly forwards v2 post-quantum hybrid E2EE envelopes bidirectionally and rejects malformed v2 envelopes", async () => {
    const forwardedMeta: EnvelopeForwardMeta[] = [];
    const relay = createRelayServer({
      host: "127.0.0.1",
      port: 0,
      onEnvelopeForwarded: (meta) => forwardedMeta.push(meta),
    });
    const info = await relay.listen();

    try {
      const nodeIdentity = generateNodeIdentity();
      const clientX25519 = generateX25519KeyPair();
      const clientMlKem = generateMlKem768KeyPair();
      const allowlistHash = hashJoinToken("pq-hybrid-client-token");

      const { peer: nodePeer, hello: nodeHello } = await openPeer(info.wsUrl);
      nodePeer.send({
        type: "register_node",
        nodeId: nodeIdentity.nodeId,
        ed25519PublicKey: nodeIdentity.ed25519PublicKeyB64,
        x25519PublicKey: nodeIdentity.x25519PublicKeyB64,
        signature: signChallenge(
          buildNodeRegistrationChallenge(nodeHello.nonce, nodeIdentity.nodeId),
          nodeIdentity.ed25519PrivateKeyPem,
        ),
        allowedClientHashes: [allowlistHash],
      });
      assert.equal((await nodePeer.next()).type, "registered");

      const { peer: clientPeer } = await openPeer(info.wsUrl);
      clientPeer.send({
        type: "connect_client",
        nodeId: nodeIdentity.nodeId,
        clientId: "client-pq",
        clientX25519PublicKey: clientX25519.publicKeyB64,
        joinTokenHash: allowlistHash,
      });
      assert.equal((await clientPeer.next()).type, "registered");
      assert.equal((await clientPeer.next()).type, "peer_joined");
      assert.equal((await nodePeer.next()).type, "peer_joined");

      // Client seals v2 PQ-hybrid request -> relay forwards blindly -> node opens
      const reqSecretMarker = "PQ_HYBRID_NURSERY_REQUEST_77";
      const reqPayload = JSON.stringify({ method: "GET", path: "/api/snapshot", marker: reqSecretMarker });
      const reqEnvelope = sealHybridPqEnvelope(
        reqPayload,
        nodeIdentity.x25519PublicKeyB64,
        nodeIdentity.mlKem768PublicKeyB64,
        "req_pq_01",
      );

      clientPeer.send({
        type: "e2ee",
        to: nodeIdentity.nodeId,
        requestId: "req_pq_01",
        envelope: reqEnvelope,
      });

      const nodeReceived = (await nodePeer.next()) as RelayE2eeMessage;
      assert.equal(nodeReceived.type, "e2ee");
      assert.equal(nodeReceived.from, "client-pq");
      assert.equal(nodeReceived.requestId, "req_pq_01");
      assert.equal(nodeReceived.envelope.v, ENVELOPE_PQ_VERSION);
      assert.equal(nodeReceived.envelope.alg, PQ_E2EE_ALGORITHM);
      assert.equal(nodeReceived.envelope.pqCt, reqEnvelope.pqCt);

      // Blindness check on raw wire frame
      const rawNodeFrame = nodePeer.rawFrames[nodePeer.rawFrames.length - 1] ?? "";
      assert.equal(rawNodeFrame.includes(reqSecretMarker), false);
      assert.equal(rawNodeFrame.includes("/api/snapshot"), false);

      const openedReq = openHybridPqEnvelope(
        nodeReceived.envelope,
        nodeIdentity.x25519PrivateKeyPem,
        nodeIdentity.mlKem768PrivateKeyPem,
        "req_pq_01",
      ).toString("utf8");
      assert.equal(openedReq, reqPayload);

      // Node seals v2 PQ-hybrid response -> relay forwards blindly -> client opens
      const resSecretMarker = "PQ_HYBRID_NURSERY_RESPONSE_88";
      const resPayload = JSON.stringify({ ok: true, telemetry: resSecretMarker });
      const resEnvelope = sealHybridPqEnvelope(
        resPayload,
        clientX25519.publicKeyB64,
        clientMlKem.publicKeyB64,
        "req_pq_01",
      );

      nodePeer.send({
        type: "e2ee",
        to: "client-pq",
        requestId: "req_pq_01",
        envelope: resEnvelope,
      });

      const clientReceived = (await clientPeer.next()) as RelayE2eeMessage;
      assert.equal(clientReceived.type, "e2ee");
      assert.equal(clientReceived.from, nodeIdentity.nodeId);
      assert.equal(clientReceived.requestId, "req_pq_01");
      assert.equal(clientReceived.envelope.v, ENVELOPE_PQ_VERSION);
      assert.equal(clientReceived.envelope.alg, PQ_E2EE_ALGORITHM);

      const rawClientFrame = clientPeer.rawFrames[clientPeer.rawFrames.length - 1] ?? "";
      assert.equal(rawClientFrame.includes(resSecretMarker), false);

      const openedRes = openHybridPqEnvelope(
        clientReceived.envelope,
        clientX25519.privateKeyPem,
        clientMlKem.privateKeyPem,
        "req_pq_01",
      ).toString("utf8");
      assert.equal(openedRes, resPayload);

      assert.equal(forwardedMeta.length, 2);

      // Malformed v2 envelopes are rejected by relay schema validation
      clientPeer.send({
        type: "e2ee",
        to: nodeIdentity.nodeId,
        requestId: "req_pq_bad_alg",
        envelope: { ...reqEnvelope, alg: "x25519-only" },
      });
      const badAlgErr = (await clientPeer.next()) as ErrorMessage;
      assert.equal(badAlgErr.type, "error");
      assert.equal(badAlgErr.code, "INVALID_MESSAGE");

      clientPeer.send({
        type: "e2ee",
        to: nodeIdentity.nodeId,
        requestId: "req_pq_bad_ct",
        envelope: { ...reqEnvelope, pqCt: Buffer.alloc(64).toString("base64") },
      });
      const badPqCtErr = (await clientPeer.next()) as ErrorMessage;
      assert.equal(badPqCtErr.type, "error");
      assert.equal(badPqCtErr.code, "INVALID_MESSAGE");

      clientPeer.close();
      await clientPeer.waitClose();
      nodePeer.close();
      await nodePeer.waitClose();
    } finally {
      await relay.close();
    }
  });
});
