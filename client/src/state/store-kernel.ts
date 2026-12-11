import type {
  ClientControlMessage,
  decodeServerControlFrame,
  PublicAppSettings,
} from "@tesroid/shared";
import type { ClientClock } from "../transport/ports.js";
import type { ActiveModalState, AppAction, AppState, AppStoreDeps } from "./app-state.js";

export type ServerControlFrame = ReturnType<typeof decodeServerControlFrame>;
export type AuthRequiredFrame = Extract<ServerControlFrame, { readonly type: "AUTH_REQUIRED" }>;
export type AuthOkFrame = Extract<ServerControlFrame, { readonly type: "AUTH_OK" }>;
export type AuthFailedFrame = Extract<ServerControlFrame, { readonly type: "AUTH_FAILED" }>;
export type SessionRoleChangedFrame = Extract<
  ServerControlFrame,
  { readonly type: "SESSION_ROLE_CHANGED" }
>;
export type PrimarySessionStatusFrame = Extract<
  ServerControlFrame,
  { readonly type: "PRIMARY_SESSION_STATUS" }
>;
export type PongFrame = Extract<ServerControlFrame, { readonly type: "PONG" }>;

export interface HudMetricsOverrides {
  readonly rttMs?: number | null;
  readonly serverBufferedMs?: number;
}

export interface StoreKernelCore {
  readonly deps: AppStoreDeps;
  readonly clock: ClientClock;
  getState(): AppState;
  dispatch(action: AppAction): void;
  isDisposed(): boolean;
}

export interface HudApi {
  recordHudActivity(): void;
  openModal(modal: ActiveModalState): void;
  closeModal(): void;
  rearmAutoDimTimer(): void;
  startPingTicker(): void;
  syncPlaybackStateFromController(): void;
  syncPlaybackHudMetrics(overrides?: HudMetricsOverrides): void;
  noteVideoFrameArrived(): void;
  handlePong(message: PongFrame): void;
}

export interface SettingsApi {
  applyAuthoritativeSettings(settings: PublicAppSettings): void;
  fetchHealth(): Promise<void>;
  refreshSettings(): Promise<void>;
}

export interface WsApi {
  sendControl(message: ClientControlMessage): boolean;
  handleWsBinaryMessage(data: Uint8Array): void;
}

export interface AuthFramesApi {
  handleAuthRequired(message: AuthRequiredFrame): void;
  handleAuthOk(message: AuthOkFrame): void;
  handleAuthFailed(message: AuthFailedFrame): void;
  handleSessionRoleChanged(message: SessionRoleChangedFrame): void;
  handlePrimarySessionStatus(message: PrimarySessionStatusFrame): void;
}

export interface AuthSessionContext extends StoreKernelCore, HudApi, SettingsApi, WsApi {
  readonly wsUrl: string;
  clearOperationalTimers(): void;
}

export interface WsFramesContext extends StoreKernelCore, HudApi, SettingsApi, AuthFramesApi {}

export interface SettingsSyncContext extends StoreKernelCore {
  recordHudActivity(): void;
  closeModal(): void;
  returnToPin(): void;
}

export interface PowerCommandsContext extends StoreKernelCore, HudApi {}

export interface HudPresentationContext extends StoreKernelCore {
  fetchHealth(): Promise<void>;
  sendControl(message: ClientControlMessage): boolean;
}
