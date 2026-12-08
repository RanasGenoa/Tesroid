import { type SystemResetResponse, WS_CLOSE_CODE } from "@tesroid/shared";
import type { ClientTimerHandle, RestApiResult } from "../transport/ports.js";
import type { StoreKernelCore } from "./store-kernel.js";

const RESTART_POLL_INTERVAL_MS = 1_500;
const RESTART_POLL_TIMEOUT_MS = 60_000;

export interface SystemResetSliceContext extends StoreKernelCore {
  clearOperationalTimers(): void;
  bootstrap(): Promise<void>;
}

function extractRemainingAttempts(
  result: Extract<RestApiResult<SystemResetResponse>, { ok: false }>,
): number | null {
  const data = result.data as unknown;
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const value = (data as { readonly remainingAttempts?: unknown }).remainingAttempts;
  return typeof value === "number" ? value : null;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 / #2.5 (AC-17, AC-18)
export class SystemResetSlice {
  private pollTimer: ClientTimerHandle | null = null;
  private pollStartedAtMs = 0;
  private inFlight = false;

  constructor(private readonly ctx: SystemResetSliceContext) {}

  async submitLegacyReset(pin?: string): Promise<boolean> {
    if (this.inFlight || this.ctx.getState().route === "RESTARTING") {
      return false;
    }
    this.inFlight = true;
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    try {
      const result = await this.ctx.deps.rest.resetLegacyData(pin);
      if (this.ctx.isDisposed()) {
        return false;
      }
      return this.handleResetApiResult(result);
    } finally {
      this.inFlight = false;
    }
  }

  async submitFactoryReset(pin: string): Promise<boolean> {
    if (this.inFlight || this.ctx.getState().route === "RESTARTING") {
      return false;
    }
    this.inFlight = true;
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    try {
      const result = await this.ctx.deps.rest.factoryReset(pin);
      if (this.ctx.isDisposed()) {
        return false;
      }
      return this.handleResetApiResult(result);
    } finally {
      this.inFlight = false;
    }
  }

  async retryRestartCheck(): Promise<void> {
    this.clearResetTimers();
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    await this.ctx.bootstrap();
  }

  clearResetTimers(): void {
    if (this.pollTimer !== null) {
      this.ctx.clock.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private handleResetApiResult(result: RestApiResult<SystemResetResponse>): boolean {
    // 既に再起動待機へ遷移済みの場合は、遅延到着した失敗応答で待機画面のエラーバナーを上書きしない。
    if (this.ctx.getState().route === "RESTARTING") {
      return false;
    }
    if (!result.ok) {
      const remaining = extractRemainingAttempts(result);
      if (remaining !== null) {
        this.ctx.dispatch({ type: "SET_PIN_ATTEMPTS", remainingAttempts: remaining });
      }
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      if (remaining !== null && remaining <= 0) {
        this.ctx.clearOperationalTimers();
        this.ctx.deps.transport.disconnect();
        this.ctx.dispatch({ type: "CLOSE_MODAL" });
        this.ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
      }
      return false;
    }

    this.enterRestartingState();
    return true;
  }

  private enterRestartingState(): void {
    this.clearResetTimers();
    this.ctx.clearOperationalTimers();
    this.ctx.deps.metrics?.stop();
    this.ctx.deps.telemetry?.setEnabled(false);
    this.ctx.deps.sessionStorage.clear();
    this.ctx.deps.rest.setToken(null);
    this.ctx.deps.transport.disconnect(WS_CLOSE_CODE.NORMAL, "System reset");
    this.ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: false });
    this.ctx.dispatch({ type: "SET_ROLE", role: null });
    this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "DISCONNECTED" });
    this.ctx.dispatch({ type: "CLOSE_MODAL" });
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "RESTARTING" });

    this.pollStartedAtMs = this.ctx.clock.nowMs();
    this.scheduleNextPoll();
  }

  private scheduleNextPoll(): void {
    this.clearResetTimers();
    this.pollTimer = this.ctx.clock.setTimeout(() => {
      this.pollTimer = null;
      void this.pollServerRecovery();
    }, RESTART_POLL_INTERVAL_MS);
  }

  private async pollServerRecovery(): Promise<void> {
    if (this.ctx.isDisposed() || this.ctx.getState().route !== "RESTARTING") {
      return;
    }

    const statusResult = await this.ctx.deps.rest.getStatus();
    if (this.ctx.isDisposed() || this.ctx.getState().route !== "RESTARTING") {
      return;
    }

    if (
      statusResult.ok &&
      statusResult.data.legacyDataDetected !== true &&
      !statusResult.data.isSetupCompleted
    ) {
      await this.ctx.bootstrap();
      return;
    }

    if (this.ctx.clock.nowMs() - this.pollStartedAtMs >= RESTART_POLL_TIMEOUT_MS) {
      this.ctx.dispatch({
        type: "SET_ERROR_BANNER",
        message:
          "コンテナの自動再起動を検知できませんでした。手動でコンテナを再起動してから「再確認」をタップしてください。",
      });
      return;
    }

    this.scheduleNextPoll();
  }
}
