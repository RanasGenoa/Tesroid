const RELAY_CONNECT_PATH = "/_relay/connect";
const MAX_BODY_BYTES = 262_144;
const MAX_CONCURRENT_REQUESTS = 16;
const REQUEST_TIMEOUT_MS = 15_000;
const BASE64_CHUNK_SIZE = 0x8000;

const STRIPPED_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "cf-connecting-ip",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
]);

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function encodeBase64(bytes) {
  if (bytes.byteLength === 0) {
    return "";
  }
  const chunks = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

function decodeBase64(base64) {
  if (!base64) {
    return new Uint8Array(0);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function constantTimeEqual(a, b) {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i += 1) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

function extractBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== "string") {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match ? match[1] : null;
}

function serializeIncomingHeaders(headers) {
  const out = {};
  for (const [key, value] of headers.entries()) {
    const lower = key.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower)) {
      continue;
    }
    out[lower] = value;
  }
  return out;
}

function buildResponseHeaders(rawHeaders) {
  const headers = new Headers();
  if (!rawHeaders || typeof rawHeaders !== "object") {
    return headers;
  }
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, String(item));
      }
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }
  return headers;
}

export class TesroidRelayObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.pending = new Map();
  }

  getActiveHomeSocket() {
    const sockets = this.state.getWebSockets("home");
    return sockets.length > 0 ? sockets[sockets.length - 1] : null;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === RELAY_CONNECT_PATH) {
      return this.handleHomeRelayUpgrade(request);
    }

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return new Response(
        JSON.stringify({
          ok: false,
          code: "WEBSOCKET_NOT_PROXIED",
          error: "Relay forwards HTTP signaling only; use WebRTC DataChannel for media.",
        }),
        { status: 426, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    return this.handleBrowserHttpRequest(request, url);
  }

  async handleHomeRelayUpgrade(request) {
    const expectedToken =
      typeof this.env.WEBRTC_RELAY_TOKEN === "string" ? this.env.WEBRTC_RELAY_TOKEN.trim() : "";
    if (!expectedToken) {
      return new Response("WEBRTC_RELAY_TOKEN is not configured", { status: 503 });
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const providedToken = extractBearerToken(request.headers.get("authorization"));
    if (providedToken === null || !(await constantTimeEqual(providedToken, expectedToken))) {
      return new Response("Unauthorized", { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const existing = this.state.getWebSockets("home");
    if (existing.length > 0) {
      for (const oldSocket of existing) {
        try {
          oldSocket.close(1000, "Replaced by newer home connection");
        } catch {
          // ignore
        }
      }
      this.rejectAllPending(503, "RELAY_RECONNECTING", "Home relay connection replaced");
    }

    this.state.acceptWebSocket(server, ["home"]);

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (ws !== this.getActiveHomeSocket() || typeof message !== "string") {
      return;
    }
    let envelope;
    try {
      envelope = JSON.parse(message);
    } catch {
      return;
    }
    if (!envelope || envelope.type !== "http_response" || typeof envelope.id !== "string") {
      return;
    }
    const entry = this.pending.get(envelope.id);
    if (entry) {
      this.pending.delete(envelope.id);
      clearTimeout(entry.timer);
      entry.resolve(envelope);
    }
  }

  webSocketClose(ws, code) {
    try {
      ws.close(code, "Closing relay socket");
    } catch {
      // ignore
    }
    const remaining = this.state.getWebSockets("home").filter((s) => s !== ws);
    if (remaining.length === 0) {
      this.rejectAllPending(503, "HOME_OFFLINE", "Home Tesroid disconnected");
    }
  }

  webSocketError(ws) {
    try {
      ws.close(1011, "Relay socket error");
    } catch {
      // ignore
    }
    const remaining = this.state.getWebSockets("home").filter((s) => s !== ws);
    if (remaining.length === 0) {
      this.rejectAllPending(503, "HOME_OFFLINE", "Home Tesroid disconnected");
    }
  }

  async handleBrowserHttpRequest(request, url) {
    const homeSocket = this.getActiveHomeSocket();
    if (homeSocket === null) {
      return new Response(
        JSON.stringify({ ok: false, code: "HOME_OFFLINE", error: "Home Tesroid is not connected" }),
        { status: 503, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    if (this.pending.size >= MAX_CONCURRENT_REQUESTS) {
      return new Response(
        JSON.stringify({
          ok: false,
          code: "RELAY_CONCURRENCY_LIMIT",
          error: "Too many concurrent requests",
        }),
        { status: 503, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    let bodyBase64;
    if (request.method !== "GET" && request.method !== "HEAD") {
      const contentLength = Number(request.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        return new Response(
          JSON.stringify({ ok: false, code: "PAYLOAD_TOO_LARGE", error: "Body exceeds 256 KiB" }),
          { status: 413, headers: { "content-type": "application/json; charset=utf-8" } },
        );
      }
      const buffer = new Uint8Array(await request.arrayBuffer());
      if (buffer.byteLength > MAX_BODY_BYTES) {
        return new Response(
          JSON.stringify({ ok: false, code: "PAYLOAD_TOO_LARGE", error: "Body exceeds 256 KiB" }),
          { status: 413, headers: { "content-type": "application/json; charset=utf-8" } },
        );
      }
      if (buffer.byteLength > 0) {
        bodyBase64 = encodeBase64(buffer);
      }
    }

    const id = crypto.randomUUID();
    const clientIp = request.headers.get("cf-connecting-ip") ?? undefined;
    const envelope = {
      type: "http_request",
      id,
      method: request.method,
      url: `${url.pathname}${url.search}`,
      headers: serializeIncomingHeaders(request.headers),
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      ...(clientIp ? { clientIp } : {}),
    };

    const responsePromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          type: "http_response",
          id,
          statusCode: 504,
          headers: { "content-type": "application/json; charset=utf-8" },
          bodyBase64: encodeBase64(
            new TextEncoder().encode(
              JSON.stringify({ ok: false, code: "RELAY_TIMEOUT", error: "Home Tesroid timed out" }),
            ),
          ),
        });
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer });
    });

    try {
      homeSocket.send(JSON.stringify(envelope));
    } catch {
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
      }
      return new Response(
        JSON.stringify({ ok: false, code: "HOME_OFFLINE", error: "Failed to forward to home" }),
        { status: 503, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    const resEnvelope = await responsePromise;
    const status = Number.isInteger(resEnvelope.statusCode) ? resEnvelope.statusCode : 502;
    const headers = buildResponseHeaders(resEnvelope.headers);
    if (NULL_BODY_STATUSES.has(status) || request.method === "HEAD") {
      return new Response(null, { status, headers });
    }
    return new Response(decodeBase64(resEnvelope.bodyBase64), { status, headers });
  }

  rejectAllPending(statusCode, code, error) {
    const bodyBase64 = encodeBase64(
      new TextEncoder().encode(JSON.stringify({ ok: false, code, error })),
    );
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({
        type: "http_response",
        id,
        statusCode,
        headers: { "content-type": "application/json; charset=utf-8" },
        bodyBase64,
      });
    }
    this.pending.clear();
  }
}

export default {
  async fetch(request, env) {
    const id = env.TESROID_RELAY.idFromName("primary");
    const stub = env.TESROID_RELAY.get(id);
    return stub.fetch(request);
  },
};
