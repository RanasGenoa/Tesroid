import type { ClientClock, ClientTimerHandle } from "../transport/ports.js";

export const PLAYBACK_STALL_THRESHOLD_MS = 2_000;
export const PLAYBACK_STALL_POLL_INTERVAL_MS = 500;

export type PageNavigationType = "navigate" | "reload" | "back_forward";

export type PlaybackStallEventData =
  | { readonly phase: "start" }
  | { readonly phase: "end"; readonly durationMs: number };

type StallWatcherState =
  | { readonly kind: "DISABLED" }
  | { readonly kind: "IDLE" }
  | { readonly kind: "ACTIVE"; readonly lastRenderAtMs: number }
  | { readonly kind: "STALLED"; readonly stalledSinceMs: number };

export interface PlaybackStallWatcherDeps {
  readonly clock: ClientClock;
  readonly onStallEvent: (data: PlaybackStallEventData) => void;
  readonly thresholdMs?: number;
  readonly pollIntervalMs?: number;
}

// Spec: docs/specs/08-observability.md#2.2 (AC-13)
export function detectPageNavigationType(): PageNavigationType {
  let perf:
    | { getEntriesByType?: (type: string) => readonly { readonly type?: string }[] }
    | undefined;
  try {
    // 実ブラウザでは performance は Window.prototype 上のアクセッサであり descriptor の .value では取得できない。
    perf = (
      globalThis as {
        performance?: {
          getEntriesByType?: (type: string) => readonly { readonly type?: string }[];
        };
      }
    ).performance;
  } catch {
    return "navigate";
  }
  const entry = perf?.getEntriesByType?.("navigation")?.[0];
  if (entry?.type === "reload") {
    return "reload";
  }
  if (entry?.type === "back_forward") {
    return "back_forward";
  }
  return "navigate";
}

// Spec: docs/specs/08-observability.md#2.2 (AC-13) — 2 秒以上の描画停止を検出し、無効時はタイマー・割当ゼロとする。
export class PlaybackStallWatcher {
  private readonly clock: ClientClock;
  private readonly onStallEvent: (data: PlaybackStallEventData) => void;
  private readonly thresholdMs: number;
  private readonly pollIntervalMs: number;
  private state: StallWatcherState = { kind: "DISABLED" };
  private pollTimer: ClientTimerHandle | null = null;

  constructor(deps: PlaybackStallWatcherDeps) {
    this.clock = deps.clock;
    this.onStallEvent = deps.onStallEvent;
    this.thresholdMs = deps.thresholdMs ?? PLAYBACK_STALL_THRESHOLD_MS;
    this.pollIntervalMs = deps.pollIntervalMs ?? PLAYBACK_STALL_POLL_INTERVAL_MS;
  }

  setEnabled(enabled: boolean): void {
    if (!enabled) {
      this.stopTimer();
      this.state = { kind: "DISABLED" };
      return;
    }
    if (this.state.kind === "DISABLED") {
      this.state = { kind: "IDLE" };
    }
  }

  reset(): void {
    this.stopTimer();
    if (this.state.kind !== "DISABLED") {
      this.state = { kind: "IDLE" };
    }
  }

  onFrameRendered(): void {
    if (this.state.kind === "DISABLED") {
      return;
    }
    const nowMs = this.clock.nowMs();
    if (this.state.kind === "STALLED") {
      const durationMs = Math.max(0, nowMs - this.state.stalledSinceMs);
      this.state = { kind: "ACTIVE", lastRenderAtMs: nowMs };
      this.onStallEvent({ phase: "end", durationMs });
      this.armTimer();
      return;
    }
    this.state = { kind: "ACTIVE", lastRenderAtMs: nowMs };
    this.armTimer();
  }

  private armTimer(): void {
    if (this.pollTimer !== null || this.state.kind !== "ACTIVE") {
      return;
    }
    this.pollTimer = this.clock.setTimeout(() => {
      this.pollTimer = null;
      this.checkStall();
    }, this.pollIntervalMs);
  }

  private checkStall(): void {
    if (this.state.kind !== "ACTIVE") {
      return;
    }
    const nowMs = this.clock.nowMs();
    if (nowMs - this.state.lastRenderAtMs >= this.thresholdMs) {
      this.state = { kind: "STALLED", stalledSinceMs: this.state.lastRenderAtMs };
      this.onStallEvent({ phase: "start" });
      return;
    }
    this.armTimer();
  }

  private stopTimer(): void {
    if (this.pollTimer !== null) {
      this.clock.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
