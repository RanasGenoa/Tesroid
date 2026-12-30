import type { WebRtcIceServerConfig } from "@tesroid/shared";
import type { Clock, ServerEnvConfig, StructuredLogger } from "../../infra/index.js";

export type WebRtcTurnFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_TURN_API_TIMEOUT_MS = 5_000;
const MIN_CACHE_TTL_MS = 10_000;
const CACHE_SAFETY_MARGIN_MS = 60_000;
const DEFAULT_TURN_TTL_SECONDS = 3_600;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeIceServerEntry(
  raw: unknown,
  includeCredentials: boolean,
): WebRtcIceServerConfig | null {
  if (!isRecord(raw)) {
    return null;
  }
  let normalizedUrls: string | string[] | null = null;
  if (typeof raw.urls === "string" && raw.urls.trim().length > 0) {
    normalizedUrls = raw.urls.trim();
  } else if (Array.isArray(raw.urls)) {
    const list = raw.urls
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    if (list.length > 0) {
      normalizedUrls = list;
    }
  }
  if (normalizedUrls === null) {
    return null;
  }
  const username =
    typeof raw.username === "string" && raw.username.length > 0 ? raw.username : undefined;
  const credential =
    typeof raw.credential === "string" && raw.credential.length > 0 ? raw.credential : undefined;
  const hasCredentials = username !== undefined || credential !== undefined;
  if (hasCredentials && !includeCredentials) {
    return null;
  }
  return {
    urls: normalizedUrls,
    ...(username !== undefined ? { username } : {}),
    ...(credential !== undefined ? { credential } : {}),
  };
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-42)
export function parseClientIceServers(
  json: string | null | undefined,
  includeCredentials: boolean,
): WebRtcIceServerConfig[] {
  if (typeof json !== "string" || json.trim().length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const out: WebRtcIceServerConfig[] = [];
  for (const raw of parsed) {
    const entry = normalizeIceServerEntry(raw, includeCredentials);
    if (entry !== null) {
      out.push(entry);
    }
  }
  return out;
}

// Cloudflare Realtime TURN の単一オブジェクト形式および汎用配列形式の双方を受理する。
// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-43)
export function parseDynamicIceServersResponse(raw: unknown): WebRtcIceServerConfig[] {
  if (!isRecord(raw) || raw.iceServers === undefined) {
    return [];
  }
  const list = Array.isArray(raw.iceServers) ? raw.iceServers : [raw.iceServers];
  const out: WebRtcIceServerConfig[] = [];
  for (const item of list) {
    const entry = normalizeIceServerEntry(item, true);
    if (entry !== null) {
      out.push(entry);
    }
  }
  return out;
}

function computeCacheDurationMs(ttlSeconds: number): number {
  const ttlMs = ttlSeconds * 1_000;
  const halfTtl = Math.floor(ttlMs / 2);
  const beforeExpiry = Math.max(MIN_CACHE_TTL_MS, ttlMs - CACHE_SAFETY_MARGIN_MS);
  return Math.max(MIN_CACHE_TTL_MS, Math.min(halfTtl, beforeExpiry));
}

export interface WebRtcIceServerProviderOptions {
  readonly env: Pick<
    ServerEnvConfig,
    | "transportMode"
    | "webrtcIceServersJson"
    | "webrtcTurnApiUrl"
    | "webrtcTurnApiToken"
    | "webrtcTurnTtlSeconds"
  >;
  readonly clock: Clock;
  readonly logger?: StructuredLogger;
  readonly fetchImpl?: WebRtcTurnFetchLike;
  readonly timeoutMs?: number;
}

interface CachedTurnServers {
  readonly servers: readonly WebRtcIceServerConfig[];
  readonly expiresAtMs: number;
}

function hasTurnSchemeUrl(server: WebRtcIceServerConfig): boolean {
  const urls = typeof server.urls === "string" ? [server.urls] : server.urls;
  return urls.some((raw) => {
    const lower = raw.trim().toLowerCase();
    return lower.startsWith("turn:") || lower.startsWith("turns:");
  });
}

function isDynamicTurnEnvConfigured(
  env: Pick<ServerEnvConfig, "transportMode" | "webrtcTurnApiUrl" | "webrtcTurnApiToken">,
): boolean {
  if ((env.transportMode ?? "ws") === "ws") {
    return false;
  }
  const url = env.webrtcTurnApiUrl ?? null;
  const token = env.webrtcTurnApiToken ?? null;
  if (url === null || token === null || token.trim().length === 0) {
    return false;
  }
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

// Spec: docs/specs/08-observability.md#2.1 (AC-15)
export function isWebRtcTurnConfigured(
  env: Pick<
    ServerEnvConfig,
    "transportMode" | "webrtcIceServersJson" | "webrtcTurnApiUrl" | "webrtcTurnApiToken"
  >,
): boolean {
  if ((env.transportMode ?? "ws") === "ws") {
    return false;
  }
  if (isDynamicTurnEnvConfigured(env)) {
    return true;
  }
  return parseClientIceServers(env.webrtcIceServersJson, true).some(hasTurnSchemeUrl);
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-42, AC-43) / docs/specs/09-deploy-infra.md#2.4 (AC-11)
export class WebRtcIceServerProvider {
  private readonly env: WebRtcIceServerProviderOptions["env"];
  private readonly clock: Clock;
  private readonly logger: StructuredLogger | undefined;
  private readonly fetchImpl: WebRtcTurnFetchLike;
  private readonly timeoutMs: number;
  private cached: CachedTurnServers | null = null;
  private inFlight: Promise<readonly WebRtcIceServerConfig[]> | null = null;

  constructor(options: WebRtcIceServerProviderOptions) {
    this.env = options.env;
    this.clock = options.clock;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TURN_API_TIMEOUT_MS;
  }

  isDynamicTurnEnabled(): boolean {
    return isDynamicTurnEnvConfigured(this.env);
  }

  isTurnConfigured(): boolean {
    return isWebRtcTurnConfigured(this.env);
  }

  async getIceServers(options: {
    readonly includeCredentials: boolean;
  }): Promise<WebRtcIceServerConfig[]> {
    const staticServers = parseClientIceServers(
      this.env.webrtcIceServersJson,
      options.includeCredentials,
    );
    if (!options.includeCredentials || !this.isDynamicTurnEnabled()) {
      return staticServers;
    }
    const dynamicServers = await this.getCachedOrFetchDynamicTurn();
    return [...staticServers, ...dynamicServers];
  }

  private async getCachedOrFetchDynamicTurn(): Promise<readonly WebRtcIceServerConfig[]> {
    const nowMs = this.clock.nowMs();
    if (this.cached !== null && nowMs < this.cached.expiresAtMs) {
      return this.cached.servers;
    }
    if (this.inFlight !== null) {
      return this.inFlight;
    }
    const promise = this.fetchDynamicTurn().finally(() => {
      if (this.inFlight === promise) {
        this.inFlight = null;
      }
    });
    this.inFlight = promise;
    return promise;
  }

  private async fetchDynamicTurn(): Promise<readonly WebRtcIceServerConfig[]> {
    const apiUrl = this.env.webrtcTurnApiUrl;
    const apiToken = this.env.webrtcTurnApiToken;
    const ttlSeconds = this.env.webrtcTurnTtlSeconds ?? DEFAULT_TURN_TTL_SECONDS;
    if (typeof apiUrl !== "string" || typeof apiToken !== "string") {
      return [];
    }

    const abortController = new AbortController();
    const timer = this.clock.setTimeout(() => {
      abortController.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(apiUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken.trim()}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ ttl: ttlSeconds }),
        signal: abortController.signal,
      });
      if (!response.ok) {
        this.logger?.info("webrtc_turn_fetch_failed", {
          reason: "http_error",
          statusCode: response.status,
        });
        return [];
      }
      const servers = parseDynamicIceServersResponse(await response.json());
      if (servers.length > 0) {
        this.cached = {
          servers,
          expiresAtMs: this.clock.nowMs() + computeCacheDurationMs(ttlSeconds),
        };
      } else {
        this.logger?.info("webrtc_turn_fetch_failed", {
          reason: "empty_or_invalid_response",
          statusCode: response.status,
        });
      }
      return servers;
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === "AbortError";
      this.logger?.info("webrtc_turn_fetch_failed", {
        reason: isTimeout ? "timeout" : "network_error",
        statusCode: null,
      });
      return [];
    } finally {
      this.clock.clearTimeout(timer);
    }
  }
}
