import type { ClientTransportKind, TransportMode, WsCloseCode } from "@tesroid/shared";
import { createBrowserWebRtcChannelFactory } from "./browser-webrtc-channel.js";
import type {
  WebRtcIcePath,
  WsClientHandlers,
  WsConnectionStatus,
  WsTransportPort,
} from "./ports.js";
import { WebRtcClientTransport } from "./webrtc-client-adapter.js";
import { ReconnectingWsClient } from "./ws-client.js";

export type { ClientTransportKind };

export interface SelectableClientTransportOptions {
  readonly wsTransport?: WsTransportPort;
  readonly webrtcTransport?: WsTransportPort;
  readonly getSearchQuery?: () => string;
  readonly initialServerMode?: TransportMode;
}

function defaultGetSearchQuery(): string {
  try {
    return typeof globalThis.location?.search === "string" ? globalThis.location.search : "";
  } catch {
    return "";
  }
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-38)
export function resolveClientTransportKind(
  serverMode: TransportMode,
  searchQuery: string,
  requestViaRelay = false,
): ClientTransportKind {
  if (serverMode === "webrtc") {
    return "webrtc";
  }
  if (serverMode === "both") {
    if (requestViaRelay) {
      return "webrtc";
    }
    const query = searchQuery.startsWith("?") ? searchQuery.slice(1) : searchQuery;
    const params = new URLSearchParams(query);
    return params.get("transport")?.trim().toLowerCase() === "webrtc" ? "webrtc" : "ws";
  }
  return "ws";
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-43)
export function resolveClientIceTransportPolicy(searchQuery: string): RTCIceTransportPolicy {
  const query = searchQuery.startsWith("?") ? searchQuery.slice(1) : searchQuery;
  const params = new URLSearchParams(query);
  return params.get("ice")?.trim().toLowerCase() === "relay" ? "relay" : "all";
}

// Spec: docs/specs/03-streaming-transport.md#2.7 (AC-38) — 永続ストレージ不使用の単一 WsTransportPort 切替ラッパー
export class SelectableClientTransport implements WsTransportPort {
  private readonly wsTransport: WsTransportPort;
  private readonly webrtcTransport: WsTransportPort;
  private readonly getSearchQuery: () => string;
  private serverMode: TransportMode;
  private requestViaRelay = false;
  private activeKind: ClientTransportKind;

  constructor(options?: SelectableClientTransportOptions) {
    this.getSearchQuery = options?.getSearchQuery ?? defaultGetSearchQuery;
    this.wsTransport = options?.wsTransport ?? new ReconnectingWsClient();
    this.webrtcTransport =
      options?.webrtcTransport ??
      new WebRtcClientTransport({
        createChannel: createBrowserWebRtcChannelFactory({
          getIceTransportPolicy: () => resolveClientIceTransportPolicy(this.getSearchQuery()),
        }),
      });
    this.serverMode = options?.initialServerMode ?? "ws";
    this.activeKind = resolveClientTransportKind(
      this.serverMode,
      this.getSearchQuery(),
      this.requestViaRelay,
    );
  }

  setServerTransportMode(
    mode: TransportMode,
    options?: { readonly requestViaRelay?: boolean },
  ): void {
    this.serverMode = mode;
    this.requestViaRelay = options?.requestViaRelay === true;
    const nextKind = resolveClientTransportKind(mode, this.getSearchQuery(), this.requestViaRelay);
    if (nextKind !== this.activeKind) {
      this.getActiveTransport().disconnect();
      this.activeKind = nextKind;
    }
  }

  getSelectedKind(): ClientTransportKind {
    return this.activeKind;
  }

  getTransportKind(): ClientTransportKind {
    return this.activeKind;
  }

  async getWebRtcIcePath(): Promise<WebRtcIcePath> {
    if (this.activeKind !== "webrtc") {
      return "unknown";
    }
    return (await this.webrtcTransport.getWebRtcIcePath?.()) ?? "unknown";
  }

  connect(url: string, handlers: WsClientHandlers): void {
    const nextKind = resolveClientTransportKind(
      this.serverMode,
      this.getSearchQuery(),
      this.requestViaRelay,
    );
    if (nextKind !== this.activeKind) {
      this.getActiveTransport().disconnect();
      this.activeKind = nextKind;
    }
    this.getActiveTransport().connect(url, handlers);
  }

  sendBinary(data: Uint8Array): boolean {
    return this.getActiveTransport().sendBinary(data);
  }

  disconnect(code?: WsCloseCode, reason?: string): void {
    this.getActiveTransport().disconnect(code, reason);
  }

  getStatus(): WsConnectionStatus {
    return this.getActiveTransport().getStatus();
  }

  private getActiveTransport(): WsTransportPort {
    return this.activeKind === "webrtc" ? this.webrtcTransport : this.wsTransport;
  }
}
