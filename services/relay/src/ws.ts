import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";

export const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const DEFAULT_MAX_PAYLOAD_BYTES = 256 * 1024; // 256 KiB

export const WS_OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

export type WsOpcode = (typeof WS_OPCODE)[keyof typeof WS_OPCODE];

export const WS_CLOSE = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  NO_STATUS_RECEIVED: 1005,
  ABNORMAL_CLOSURE: 1006,
  INVALID_PAYLOAD: 1007,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  INTERNAL_ERROR: 1011,
} as const;

export type WsCloseCode = (typeof WS_CLOSE)[keyof typeof WS_CLOSE];

export interface WsConnectionOptions {
  isServer: boolean;
  maxPayloadBytes?: number;
  maxWritableBufferBytes?: number;
}

export interface ConnectWebSocketOptions {
  headers?: Record<string, string>;
  maxPayloadBytes?: number;
  connectTimeoutMs?: number;
  rejectUnauthorized?: boolean;
}

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export function computeAcceptKey(secWebSocketKey: string): string {
  return createHash("sha1").update(secWebSocketKey + WS_GUID, "ascii").digest("base64");
}

function isValidSecWebSocketKey(key: string): boolean {
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key)) {
    return false;
  }
  return Buffer.from(key, "base64").length === 16;
}

function isValidCloseCode(code: number): boolean {
  if (code < 1000 || code > 4999) {
    return false;
  }
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) {
    return false;
  }
  if (code >= 1016 && code <= 2999) {
    return false;
  }
  return true;
}

/**
 * Encode a single RFC 6455 frame (FIN=1, RSV=0).
 */
export function encodeFrame(opcode: number, payload: Buffer, mask: boolean): Buffer {
  const payloadLen = payload.length;
  let headerLen = 2;
  if (payloadLen >= 126 && payloadLen <= 0xffff) {
    headerLen += 2;
  } else if (payloadLen > 0xffff) {
    headerLen += 8;
  }
  if (mask) {
    headerLen += 4;
  }

  const out = Buffer.allocUnsafe(headerLen + payloadLen);
  out[0] = 0x80 | (opcode & 0x0f);

  const maskBit = mask ? 0x80 : 0x00;
  let offset = 2;
  if (payloadLen < 126) {
    out[1] = maskBit | payloadLen;
  } else if (payloadLen <= 0xffff) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(payloadLen, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(payloadLen), 2);
    offset = 10;
  }

  if (mask) {
    const maskKey = randomBytes(4);
    maskKey.copy(out, offset);
    offset += 4;
    for (let i = 0; i < payloadLen; i += 1) {
      out[offset + i] = payload[i] ^ maskKey[i & 3];
    }
  } else {
    payload.copy(out, offset);
  }

  return out;
}

function buildClosePayload(code: number, reason: string): Buffer {
  const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return payload;
}

/**
 * Minimal hardened RFC 6455 WebSocket connection wrapping a Node Duplex socket.
 *
 * Events:
 * - "message" (data: string | Buffer, isBinary: boolean)
 * - "ping" (payload: Buffer)
 * - "pong" (payload: Buffer)
 * - "close" (code: number, reason: string)
 * - "error" (err: Error)
 */
export class WsConnection extends EventEmitter {
  private readonly socket: Duplex;
  private readonly isServer: boolean;
  private readonly maxPayloadBytes: number;
  private readonly maxWritableBufferBytes: number;

  private rxBuffer: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragLength = 0;
  private pendingMessages: Array<{ data: string | Buffer; isBinary: boolean; bytes: number }> = [];
  private pendingMessageBytes = 0;
  private flushScheduled = false;

  private closeSent = false;
  private closed = false;
  private closeCode: number = WS_CLOSE.ABNORMAL_CLOSURE;
  private closeReason = "";

  public lastActivityAt: number = Date.now();
  public lastPongAt: number = Date.now();
  public awaitingPong = false;

  constructor(socket: Duplex, options: WsConnectionOptions) {
    super();
    this.socket = socket;
    this.isServer = options.isServer;
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.maxWritableBufferBytes = options.maxWritableBufferBytes ?? this.maxPayloadBytes * 4;

    this.on("newListener", (eventName: string | symbol) => {
      if (eventName === "message" && this.pendingMessages.length > 0 && !this.flushScheduled) {
        this.flushScheduled = true;
        queueMicrotask(() => {
          this.flushScheduled = false;
          this.flushPendingMessages();
        });
      }
    });

    this.socket.on("data", this.handleData);
    this.socket.on("close", this.handleSocketClose);
    this.socket.on("error", this.handleSocketError);
    this.socket.on("end", this.handleSocketEnd);
  }

  get isOpen(): boolean {
    return !this.closed && !this.closeSent && !this.socket.destroyed && this.socket.writable;
  }

  /**
   * Feed initial buffered bytes (such as `head` from an HTTP Upgrade event) into the parser.
   */
  feedInitialData(chunk: Buffer): void {
    if (chunk.length === 0 || this.closed) {
      return;
    }
    queueMicrotask(() => {
      if (!this.closed) {
        this.handleData(chunk);
      }
    });
  }

  sendText(text: string): boolean {
    const payload = Buffer.from(text, "utf8");
    return this.writeFrame(WS_OPCODE.TEXT, payload);
  }

  sendJson(value: unknown): boolean {
    return this.sendText(JSON.stringify(value));
  }

  sendBinary(data: Uint8Array): boolean {
    const payload = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return this.writeFrame(WS_OPCODE.BINARY, payload);
  }

  sendPing(payload: Buffer = Buffer.alloc(0)): boolean {
    if (payload.length > 125) {
      throw new Error("WebSocket ping payload cannot exceed 125 bytes");
    }
    this.awaitingPong = true;
    return this.writeFrame(WS_OPCODE.PING, payload);
  }

  sendPong(payload: Buffer = Buffer.alloc(0)): boolean {
    if (payload.length > 125) {
      throw new Error("WebSocket pong payload cannot exceed 125 bytes");
    }
    return this.writeFrame(WS_OPCODE.PONG, payload);
  }

  /**
   * Low-level raw socket write intended for wire-level tests (e.g. malformed or oversized frames).
   */
  sendRaw(rawBytes: Buffer): boolean {
    if (this.closed || this.socket.destroyed || !this.socket.writable) {
      return false;
    }
    this.socket.write(rawBytes);
    return true;
  }

  close(code: number = WS_CLOSE.NORMAL, reason = ""): void {
    if (this.closed) {
      return;
    }
    if (!this.closeSent) {
      this.closeSent = true;
      this.closeCode = code;
      this.closeReason = reason;
      if (!this.socket.destroyed && this.socket.writable) {
        const frame = encodeFrame(WS_OPCODE.CLOSE, buildClosePayload(code, reason), !this.isServer);
        this.socket.write(frame, () => {
          if (!this.socket.destroyed) {
            this.socket.end();
          }
        });
      }
    }
    const timer = setTimeout(() => {
      if (!this.socket.destroyed) {
        this.socket.destroy();
      }
    }, 1500);
    timer.unref();
  }

  terminate(): void {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
    this.finalizeClose();
  }

  private writeFrame(opcode: number, payload: Buffer): boolean {
    if (!this.isOpen) {
      return false;
    }
    if (this.socket.writableLength > this.maxWritableBufferBytes) {
      this.failProtocol(WS_CLOSE.GOING_AWAY, "Backpressure limit exceeded");
      return false;
    }
    const frame = encodeFrame(opcode, payload, !this.isServer);
    this.socket.write(frame);
    return true;
  }

  private readonly handleData = (chunk: Buffer): void => {
    if (this.closed) {
      return;
    }
    this.lastActivityAt = Date.now();
    this.rxBuffer = this.rxBuffer.length === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk]);

    // Guard against unbounded buffering before frame completion.
    if (this.rxBuffer.length > this.maxPayloadBytes + 128) {
      this.failProtocol(WS_CLOSE.MESSAGE_TOO_BIG, "Frame buffer exceeds maximum payload size");
      return;
    }

    this.parseFrames();
  };

  private parseFrames(): void {
    while (!this.closed && this.rxBuffer.length >= 2) {
      const byte0 = this.rxBuffer[0];
      const byte1 = this.rxBuffer[1];

      const fin = (byte0 & 0x80) !== 0;
      const rsv = byte0 & 0x70;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;

      if (rsv !== 0) {
        this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Non-zero RSV bits");
        return;
      }

      // RFC 6455 Section 5.1: client->server frames MUST be masked; server->client frames MUST NOT be masked.
      if (this.isServer && !masked) {
        this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Unmasked client frame");
        return;
      }
      if (!this.isServer && masked) {
        this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Masked server frame");
        return;
      }

      const isControl = opcode >= 0x8;
      if (isControl && !fin) {
        this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Fragmented control frame");
        return;
      }

      const isKnownOpcode =
        opcode === WS_OPCODE.CONTINUATION ||
        opcode === WS_OPCODE.TEXT ||
        opcode === WS_OPCODE.BINARY ||
        opcode === WS_OPCODE.CLOSE ||
        opcode === WS_OPCODE.PING ||
        opcode === WS_OPCODE.PONG;
      if (!isKnownOpcode) {
        this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Unsupported opcode");
        return;
      }

      let offset = 2;
      if (payloadLen === 126) {
        if (this.rxBuffer.length < 4) {
          return;
        }
        payloadLen = this.rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuffer.length < 10) {
          return;
        }
        const bigLen = this.rxBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.failProtocol(WS_CLOSE.MESSAGE_TOO_BIG, "Payload exceeds maximum allowed size");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (isControl && payloadLen > 125) {
        this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Control frame payload exceeds 125 bytes");
        return;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.failProtocol(WS_CLOSE.MESSAGE_TOO_BIG, "Payload exceeds maximum allowed size");
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (this.rxBuffer.length < totalFrameLen) {
        return;
      }

      let payload: Buffer;
      if (masked) {
        const maskKey = this.rxBuffer.subarray(offset, offset + 4);
        const maskedPayload = this.rxBuffer.subarray(offset + 4, totalFrameLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = maskedPayload[i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(this.rxBuffer.subarray(offset, totalFrameLen));
      }

      this.rxBuffer = this.rxBuffer.subarray(totalFrameLen);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === WS_OPCODE.PING) {
      this.emit("ping", payload);
      if (this.isOpen) {
        this.sendPong(payload);
      }
      return;
    }

    if (opcode === WS_OPCODE.PONG) {
      this.lastPongAt = Date.now();
      this.awaitingPong = false;
      this.emit("pong", payload);
      return;
    }

    if (opcode === WS_OPCODE.CLOSE) {
      let code: number = WS_CLOSE.NO_STATUS_RECEIVED;
      let reason = "";
      if (payload.length === 1) {
        this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Invalid close frame length");
        return;
      }
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        if (!isValidCloseCode(code)) {
          this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Invalid close status code");
          return;
        }
        try {
          reason = utf8FatalDecoder.decode(payload.subarray(2));
        } catch {
          this.failProtocol(WS_CLOSE.INVALID_PAYLOAD, "Invalid UTF-8 in close reason");
          return;
        }
      }

      this.closeCode = code;
      this.closeReason = reason;
      if (!this.closeSent) {
        this.closeSent = true;
        const replyCode = code === WS_CLOSE.NO_STATUS_RECEIVED ? WS_CLOSE.NORMAL : code;
        if (!this.socket.destroyed && this.socket.writable) {
          const frame = encodeFrame(WS_OPCODE.CLOSE, buildClosePayload(replyCode, ""), !this.isServer);
          this.socket.write(frame, () => {
            if (!this.socket.destroyed) {
              this.socket.end();
            }
          });
        }
      } else if (!this.socket.destroyed) {
        this.socket.end();
      }
      this.finalizeClose();
      return;
    }

    // Data frames (TEXT, BINARY, CONTINUATION)
    if (opcode === WS_OPCODE.CONTINUATION) {
      if (this.fragOpcode === null) {
        this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "Unexpected continuation frame");
        return;
      }
      this.fragLength += payload.length;
      if (this.fragLength > this.maxPayloadBytes) {
        this.failProtocol(WS_CLOSE.MESSAGE_TOO_BIG, "Fragmented message exceeds maximum payload size");
        return;
      }
      this.fragChunks.push(payload);
      if (!fin) {
        return;
      }
      const assembled = Buffer.concat(this.fragChunks, this.fragLength);
      const originalOpcode = this.fragOpcode;
      this.fragOpcode = null;
      this.fragChunks = [];
      this.fragLength = 0;
      this.deliverDataMessage(originalOpcode, assembled);
      return;
    }

    // TEXT or BINARY
    if (this.fragOpcode !== null) {
      this.failProtocol(WS_CLOSE.PROTOCOL_ERROR, "New data frame received before previous fragmented message ended");
      return;
    }

    if (!fin) {
      this.fragOpcode = opcode;
      this.fragChunks = [payload];
      this.fragLength = payload.length;
      return;
    }

    this.deliverDataMessage(opcode, payload);
  }

  private deliverDataMessage(opcode: number, payload: Buffer): void {
    if (opcode === WS_OPCODE.TEXT) {
      let text: string;
      try {
        text = utf8FatalDecoder.decode(payload);
      } catch {
        this.failProtocol(WS_CLOSE.INVALID_PAYLOAD, "Invalid UTF-8 in text frame");
        return;
      }
      this.dispatchOrQueueMessage(text, false, payload.length);
      return;
    }
    this.dispatchOrQueueMessage(payload, true, payload.length);
  }

  private dispatchOrQueueMessage(data: string | Buffer, isBinary: boolean, bytes: number): void {
    if (this.listenerCount("message") > 0 && this.pendingMessages.length === 0) {
      this.emit("message", data, isBinary);
      return;
    }
    this.pendingMessageBytes += bytes;
    if (this.pendingMessageBytes > this.maxPayloadBytes * 4) {
      this.failProtocol(WS_CLOSE.MESSAGE_TOO_BIG, "Unread message buffer exceeded");
      return;
    }
    this.pendingMessages.push({ data, isBinary, bytes });
    if (this.listenerCount("message") > 0 && !this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => {
        this.flushScheduled = false;
        this.flushPendingMessages();
      });
    }
  }

  private flushPendingMessages(): void {
    while (this.pendingMessages.length > 0 && this.listenerCount("message") > 0) {
      const next = this.pendingMessages.shift()!;
      this.pendingMessageBytes -= next.bytes;
      this.emit("message", next.data, next.isBinary);
    }
  }

  private failProtocol(code: number, reason: string): void {
    if (this.closed) {
      return;
    }
    this.rxBuffer = Buffer.alloc(0);
    this.fragChunks = [];
    this.fragOpcode = null;
    this.fragLength = 0;

    this.closeCode = code;
    this.closeReason = reason;

    if (!this.closeSent && !this.socket.destroyed && this.socket.writable) {
      this.closeSent = true;
      const frame = encodeFrame(WS_OPCODE.CLOSE, buildClosePayload(code, reason), !this.isServer);
      this.socket.write(frame, () => {
        if (!this.socket.destroyed) {
          this.socket.destroy();
        }
      });
    } else if (!this.socket.destroyed) {
      this.socket.destroy();
    }
    this.finalizeClose();
  }

  private readonly handleSocketEnd = (): void => {
    this.finalizeClose();
  };

  private readonly handleSocketClose = (): void => {
    this.finalizeClose();
  };

  private readonly handleSocketError = (err: Error): void => {
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
    this.finalizeClose();
  };

  private finalizeClose(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.rxBuffer = Buffer.alloc(0);
    this.fragChunks = [];
    this.fragOpcode = null;
    this.pendingMessages = [];
    this.pendingMessageBytes = 0;
    this.socket.off("data", this.handleData);
    this.socket.off("close", this.handleSocketClose);
    this.socket.off("error", this.handleSocketError);
    this.socket.off("end", this.handleSocketEnd);
    // Swallow late socket errors (e.g. ECONNRESET) that can arrive after close/end.
    this.socket.on("error", () => {});
    this.emit("close", this.closeCode, this.closeReason);
  }
}

export function rejectUpgrade(socket: Duplex, statusCode: number, statusText: string, body = statusText): void {
  if (!socket.destroyed && socket.writable) {
    const bodyBuf = Buffer.from(body, "utf8");
    const response =
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${bodyBuf.length}\r\n` +
      "\r\n";
    socket.write(response);
    socket.end(bodyBuf);
  }
  socket.destroy();
}

/**
 * Validate an incoming HTTP Upgrade request per RFC 6455 and return a server-side `WsConnection`.
 * Writes an HTTP error response and returns `null` if the handshake is invalid.
 */
export function upgradeHttpToWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options?: { maxPayloadBytes?: number; maxWritableBufferBytes?: number },
): WsConnection | null {
  if (req.method !== "GET") {
    rejectUpgrade(socket, 405, "Method Not Allowed");
    return null;
  }

  const upgradeHeader = req.headers.upgrade;
  const connectionHeader = req.headers.connection;
  const versionHeader = req.headers["sec-websocket-version"];
  const keyHeader = req.headers["sec-websocket-key"];

  const hasWebsocketUpgrade = typeof upgradeHeader === "string" && upgradeHeader.toLowerCase() === "websocket";
  const hasUpgradeToken =
    typeof connectionHeader === "string" &&
    connectionHeader
      .toLowerCase()
      .split(",")
      .some((part) => part.trim() === "upgrade");

  if (!hasWebsocketUpgrade || !hasUpgradeToken || versionHeader !== "13" || typeof keyHeader !== "string" || !isValidSecWebSocketKey(keyHeader)) {
    rejectUpgrade(socket, 400, "Bad Request", "Invalid WebSocket upgrade headers");
    return null;
  }

  const acceptKey = computeAcceptKey(keyHeader);
  const handshakeResponse =
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
    "\r\n";

  if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
    socket.setNoDelay(true);
  }
  socket.write(handshakeResponse);

  const ws = new WsConnection(socket, {
    isServer: true,
    maxPayloadBytes: options?.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
    maxWritableBufferBytes: options?.maxWritableBufferBytes,
  });
  ws.feedInitialData(head);
  return ws;
}

/**
 * Lightweight zero-dependency RFC 6455 WebSocket client over `node:http` / `node:https`.
 */
export function connectWebSocket(urlStr: string, options: ConnectWebSocketOptions = {}): Promise<WsConnection> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isSecure = parsed.protocol === "wss:";
    if (parsed.protocol !== "ws:" && !isSecure) {
      reject(new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`));
      return;
    }

    const secKey = randomBytes(16).toString("base64");
    const expectedAccept = computeAcceptKey(secKey);

    const transport = isSecure ? https : http;
    const reqOptions: http.RequestOptions & { rejectUnauthorized?: boolean } = {
      protocol: isSecure ? "https:" : "http:",
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: {
        ...options.headers,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": secKey,
      },
    };
    if (isSecure && options.rejectUnauthorized !== undefined) {
      reqOptions.rejectUnauthorized = options.rejectUnauthorized;
    }

    let settled = false;
    const finish = (err: Error | null, ws?: WsConnection) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutHandle);
      if (err) {
        reject(err);
      } else if (ws) {
        resolve(ws);
      }
    };

    const req = transport.request(reqOptions);

    const timeoutMs = options.connectTimeoutMs ?? 10_000;
    const timeoutHandle = setTimeout(() => {
      req.destroy(new Error(`WebSocket connect timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeoutHandle.unref();

    req.on("upgrade", (res, socket, head) => {
      const accept = res.headers["sec-websocket-accept"];
      if (res.statusCode !== 101 || accept !== expectedAccept) {
        socket.destroy();
        finish(new Error(`WebSocket handshake failed (status=${res.statusCode})`));
        return;
      }

      if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
        socket.setNoDelay(true);
      }
      const ws = new WsConnection(socket, {
        isServer: false,
        maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
      });
      ws.feedInitialData(head);
      finish(null, ws);
    });

    req.on("response", (res) => {
      res.resume();
      finish(new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode ?? 0}`));
    });

    req.on("error", (err) => {
      finish(err);
    });

    req.end();
  });
}
