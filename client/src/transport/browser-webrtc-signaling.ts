import type { WebRtcSignalAnswerResponse } from "@tesroid/shared";
import type { ClientClock, FetchLike, WebRtcChannelState } from "./ports.js";
import type { BrowserRtcStatsReportLike } from "./webrtc-ice-stats.js";

export interface BrowserRtcDataChannelLike {
  binaryType: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  send(data: Uint8Array | ArrayBuffer): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface BrowserRtcSessionDescriptionLike {
  readonly type: string;
  readonly sdp?: string;
}

export interface BrowserRtcPeerConnectionLike {
  readonly iceGatheringState: string;
  readonly iceConnectionState?: string;
  readonly connectionState?: string;
  readonly localDescription: BrowserRtcSessionDescriptionLike | null;
  createDataChannel(
    label: string,
    init?: { readonly ordered?: boolean },
  ): BrowserRtcDataChannelLike;
  createOffer(): Promise<BrowserRtcSessionDescriptionLike>;
  setLocalDescription(description: BrowserRtcSessionDescriptionLike): Promise<void>;
  setRemoteDescription(description: BrowserRtcSessionDescriptionLike): Promise<void>;
  getStats?(): Promise<BrowserRtcStatsReportLike>;
  close(): void;
  onicegatheringstatechange: ((event: unknown) => void) | null;
  oniceconnectionstatechange?: ((event: unknown) => void) | null;
  onconnectionstatechange: ((event: unknown) => void) | null;
}

export type BrowserRtcPeerConnectionFactory = (
  config: RTCConfiguration,
) => BrowserRtcPeerConnectionLike;

export function defaultCreatePeerConnection(
  config: RTCConfiguration,
): BrowserRtcPeerConnectionLike {
  if (typeof globalThis.RTCPeerConnection !== "function") {
    throw new Error("RTCPeerConnection is not available in this environment");
  }
  return new globalThis.RTCPeerConnection(config) as unknown as BrowserRtcPeerConnectionLike;
}

export function mapReadyState(raw: string): WebRtcChannelState {
  switch (raw) {
    case "open":
      return "open";
    case "closing":
      return "closing";
    case "closed":
      return "closed";
    default:
      return "connecting";
  }
}

export function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export function waitForIceGathering(
  pc: BrowserRtcPeerConnectionLike,
  clock: ClientClock,
  timeoutMs: number,
): Promise<void> {
  if (pc.iceGatheringState === "complete") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pc.onicegatheringstatechange = null;
      clock.clearTimeout(timer);
      resolve();
    };
    const timer = clock.setTimeout(finish, timeoutMs);
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") {
        finish();
      }
    };
  });
}

export function parseAnswerResponse(raw: unknown): WebRtcSignalAnswerResponse | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (record.type !== "answer" || typeof record.sdp !== "string" || record.sdp.length === 0) {
    return null;
  }
  return { type: "answer", sdp: record.sdp };
}

export function parseIceConfigResponse(raw: unknown): RTCIceServer[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const iceServers = (raw as Record<string, unknown>).iceServers;
  if (!Array.isArray(iceServers)) return [];
  const result: RTCIceServer[] = [];
  for (const item of iceServers) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const urls =
      typeof entry.urls === "string" && entry.urls.trim().length > 0
        ? entry.urls.trim()
        : Array.isArray(entry.urls)
          ? entry.urls
              .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
              .map((u) => u.trim())
          : [];
    if (urls.length === 0) continue;
    result.push({
      urls,
      ...(typeof entry.username === "string" && entry.username.length > 0
        ? { username: entry.username }
        : {}),
      ...(typeof entry.credential === "string" && entry.credential.length > 0
        ? { credential: entry.credential }
        : {}),
    });
  }
  return result;
}

export function hasTurnServerInIceConfig(servers: readonly RTCIceServer[]): boolean {
  for (const server of servers) {
    const urls = typeof server.urls === "string" ? [server.urls] : server.urls;
    for (const raw of urls) {
      const lower = raw.trim().toLowerCase();
      if (lower.startsWith("turn:") || lower.startsWith("turns:")) {
        return true;
      }
    }
  }
  return false;
}

export async function isDeviceUnapprovedResponse(response: {
  readonly status: number;
  json(): Promise<unknown>;
}): Promise<boolean> {
  if (response.status !== 401) {
    return false;
  }
  try {
    const body = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      (body as Record<string, unknown>).code === "DEVICE_UNAPPROVED"
    );
  } catch {
    return false;
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-42) — 取得失敗時は空配列へ安全フォールバックする
export async function fetchIceServers(
  baseUrl: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<{ readonly iceServers: RTCIceServer[]; readonly deviceUnapproved: boolean }> {
  try {
    const response = await fetchImpl(`${baseUrl}/api/webrtc/ice-config`, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!response.ok) {
      return {
        iceServers: [],
        deviceUnapproved: await isDeviceUnapprovedResponse(response),
      };
    }
    return {
      iceServers: parseIceConfigResponse(await response.json()),
      deviceUnapproved: false,
    };
  } catch {
    return { iceServers: [], deviceUnapproved: false };
  }
}
