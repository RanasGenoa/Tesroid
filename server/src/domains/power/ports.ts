import type { PowerActionResult, PowerState, PowerStatusSnapshot } from "@tesroid/shared";

export interface PowerBrowserPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  freezeTree(): Promise<void>;
  resumeTree(options?: { readonly skipDeferredCdpSync?: boolean }): Promise<void>;
  restartBrowser(): Promise<void>;
  setMonitoringPaused(paused: boolean): void;
  getCurrentPageInfo(): { readonly url: string | null; readonly title: string | null };
}

export interface PowerEncoderPort {
  ensureDualRunning(): Promise<void>;
  stopAll(): Promise<void>;
  advanceEpochAndResetClock(): number;
  pauseWithTimelineComp(): Promise<void>;
  clearTimelineComp(): void;
  getCurrentEpoch(): number;
  reemitCachedAudioConfig?(): void;
}

export interface PowerStreamingPort {
  clearBufferAndQueues(): void;
  broadcastPowerState(state: PowerState, streamEpoch: number): void;
  onPowerActive(streamEpoch: number): void;
  onPowerSleep(): void;
  onPowerHoldEntered(atMs: number): void;
  onPowerHoldExited(newStreamEpoch: number, reason: HoldExitReason, atMs?: number): void;
}

export interface PowerSessionPort {
  hasActivePrimaryOrActing(): boolean;
  demoteAllStreamingToStandby(streamEpoch: number): void;
  promoteStandbyToStreaming(streamEpoch: number): void;
  clearPrimaryFeedback(): void;
  // スリープ移行でセッション継続引き継ぎを無効化する（仕様 02 AC-09: 自動スリープ移行後は新規切替）。
  clearSessionContinuationToken(): void;
}

export type HoldExitReason = "DRAINED" | "INTERACTION" | "NEW_PRIMARY" | "LIVE_FALLBACK" | "RESET";
export type PrimaryConnectMode = "NEW_SESSION" | "RECONNECT";

export interface PowerControllerPort {
  getStatus(): PowerStatusSnapshot;
  ensureActive(): Promise<PowerActionResult>;
  sleep(): Promise<PowerActionResult>;
  resume(): Promise<PowerActionResult>;
  restartBrowser(): Promise<PowerActionResult>;
  enterBufferHold(): Promise<PowerActionResult>;
  exitBufferHold(reason: HoldExitReason, atMs?: number): Promise<PowerActionResult>;
  onPrimaryConnected(mode: PrimaryConnectMode): Promise<void>;
  onPrimaryDisconnected(): void;
  runSerialized<T>(task: () => Promise<T>): Promise<T>;
  dispose(): void;
}
