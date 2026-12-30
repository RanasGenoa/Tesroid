import type {
  AdminInviteResponse,
  AdminInviteStatusResponse,
  ClientMetricsSample,
  ClientTransportKind,
  DeviceGateStatusResponse,
  DeviceOnboardingCompleteRequest,
  DeviceOnboardingCompleteResponse,
  HealthResponse,
  MetricsSummary,
  OnlineHelpInfoResponse,
  PowerActionResult,
  PowerStatusSnapshot,
  PublicAppSettings,
  SessionRole,
  SettingsUpdateInput,
  SetupRequestInput,
  SystemResetResponse,
  SystemStatusResponse,
  TelemetryReportingStatus,
  TelemetryReportPayload,
  TelemetrySessionSummary,
  WebRtcIcePath,
  WsCloseCode,
} from "@tesroid/shared";

export type { WebRtcIcePath };

export interface ClientTimerHandle {
  cancel(): void;
}

export interface ClientClock {
  nowMs(): number;
  setTimeout(callback: () => void, delayMs: number): ClientTimerHandle;
  clearTimeout(handle: ClientTimerHandle): void;
}

export function createBrowserClock(): ClientClock {
  return {
    nowMs: () => Date.now(),
    setTimeout: (callback, delayMs) => {
      const id = globalThis.setTimeout(callback, delayMs);
      return {
        cancel: () => {
          globalThis.clearTimeout(id);
        },
      };
    },
    clearTimeout: (handle) => {
      handle.cancel();
    },
  };
}

export const WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

export interface WebSocketMessageEventLike {
  readonly data: unknown;
}

export interface WebSocketCloseEventLike {
  readonly code: number;
  readonly reason: string;
}

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type WsConnectionStatus = "DISCONNECTED" | "CONNECTING" | "CONNECTED" | "TERMINAL_CLOSED";

export interface WsCloseEventInfo {
  readonly code: number;
  readonly reason: string;
  readonly terminal: boolean;
}

export type TransportAttemptPhase =
  | { readonly kind: "ws_connecting" }
  | { readonly kind: "webrtc_fetching_ice" }
  | {
      readonly kind: "webrtc_gathering_ice";
      readonly policy: RTCIceTransportPolicy;
      readonly hasTurnServer?: boolean;
    }
  | { readonly kind: "webrtc_signaling"; readonly policy: RTCIceTransportPolicy }
  | {
      readonly kind: "webrtc_ice_connecting";
      readonly policy: RTCIceTransportPolicy;
      readonly icePath: WebRtcIcePath;
    }
  | {
      readonly kind: "transport_open";
      readonly transport: ClientTransportKind;
      readonly icePath: WebRtcIcePath;
    }
  | {
      readonly kind: "webrtc_ice_path_updated";
      readonly icePath: WebRtcIcePath;
    };

export interface WsClientHandlers {
  readonly onOpen?: () => void;
  readonly onBinaryMessage: (data: Uint8Array) => void;
  readonly onClose?: (info: WsCloseEventInfo) => void;
  readonly onError?: () => void;
  readonly onPhaseChange?: (phase: TransportAttemptPhase) => void;
}

export interface WsTransportPort {
  connect(url: string, handlers: WsClientHandlers): void;
  sendBinary(data: Uint8Array): boolean;
  disconnect(code?: WsCloseCode, reason?: string): void;
  getStatus(): WsConnectionStatus;
  getTransportKind?(): ClientTransportKind;
  getWebRtcIcePath?(): Promise<WebRtcIcePath>;
}

export type WebRtcChannelState = "connecting" | "open" | "closing" | "closed";

export interface WebRtcClientChannelLike {
  readonly readyState: WebRtcChannelState;
  readonly bufferedAmount: number;
  send(data: Uint8Array): void;
  close(): void;
  getIcePath?(): Promise<WebRtcIcePath>;
  onopen: (() => void) | null;
  onmessage: ((data: Uint8Array) => void) | null;
  onclose: (() => void) | null;
  onerror: ((error: unknown) => void) | null;
  onphasechange?: ((phase: TransportAttemptPhase) => void) | null;
}

export type WebRtcClientChannelFactory = (url: string) => WebRtcClientChannelLike;

export type RestApiResult<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly code?: string;
      readonly data?: T;
    };

export interface PinVerifyApiResponse {
  readonly ok: boolean;
  readonly token?: string;
  readonly role?: SessionRole;
  readonly remainingAttempts?: number;
  readonly error?: string;
}

export interface RestApiClientPort {
  setToken(token: string | null): void;
  getStatus(): Promise<RestApiResult<SystemStatusResponse>>;
  getOnlineHelp?(): Promise<RestApiResult<OnlineHelpInfoResponse>>;
  getHealth(): Promise<RestApiResult<HealthResponse>>;
  completeSetup(input: SetupRequestInput): Promise<RestApiResult<PublicAppSettings>>;
  verifyPin(pin: string): Promise<RestApiResult<PinVerifyApiResponse>>;
  verifyDevice(): Promise<RestApiResult<PinVerifyApiResponse>>;
  getSettings(): Promise<RestApiResult<PublicAppSettings>>;
  updateSettings(patch: SettingsUpdateInput): Promise<RestApiResult<PublicAppSettings>>;
  getPowerStatus(): Promise<RestApiResult<PowerStatusSnapshot>>;
  sleepPower(): Promise<RestApiResult<PowerActionResult>>;
  resumePower(): Promise<RestApiResult<PowerActionResult>>;
  restartBrowser(): Promise<RestApiResult<PowerActionResult>>;
  resetStream(): Promise<RestApiResult<PowerActionResult>>;
  getMetricsSummary(): Promise<RestApiResult<MetricsSummary>>;
  getMetricsHistory(limit?: number): Promise<RestApiResult<readonly ClientMetricsSample[]>>;
  listTelemetrySessions(): Promise<RestApiResult<readonly TelemetrySessionSummary[]>>;
  deleteTelemetrySessions(): Promise<RestApiResult<{ readonly ok: boolean }>>;
  getTelemetryReportingStatus?(): Promise<RestApiResult<TelemetryReportingStatus>>;
  setTelemetryReportingEnabled?(enabled: boolean): Promise<RestApiResult<TelemetryReportingStatus>>;
  getTelemetryReportingPreview?(): Promise<RestApiResult<TelemetryReportPayload>>;
  resetTelemetryReportingId?(): Promise<RestApiResult<TelemetryReportingStatus>>;
  resetLegacyData(pin?: string): Promise<RestApiResult<SystemResetResponse>>;
  factoryReset(pin: string): Promise<RestApiResult<SystemResetResponse>>;
  getDeviceGateStatus(): Promise<RestApiResult<DeviceGateStatusResponse>>;
  setDeviceGateEnabled(enabled: boolean): Promise<RestApiResult<DeviceGateStatusResponse>>;
  createAdminInvite(): Promise<RestApiResult<AdminInviteResponse>>;
  getAdminInviteStatus(inviteId: string): Promise<RestApiResult<AdminInviteStatusResponse>>;
  completeDeviceOnboarding(
    input: DeviceOnboardingCompleteRequest,
  ): Promise<RestApiResult<DeviceOnboardingCompleteResponse>>;
  issueDeviceTrust(): Promise<RestApiResult<{ readonly ok: boolean; readonly issued: boolean }>>;
}
