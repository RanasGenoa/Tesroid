import type { AlignedDimensions } from "@tesroid/shared";
import type { ManagedProcess } from "../../infra/index.js";
import type { BrowserServiceDeps } from "./browser-service.js";
import type { BrowserPageInfo, PageNavigationEvent } from "./ports.js";

export type BrowserLifecycleState =
  | { readonly kind: "IDLE" }
  | { readonly kind: "STARTING" }
  | { readonly kind: "RUNNING" }
  | {
      readonly kind: "FROZEN";
      readonly previousKind: "IDLE" | "RUNNING";
      readonly pendingViewportSync: boolean;
    }
  | { readonly kind: "RESTARTING"; readonly previousKind: "IDLE" | "RUNNING" }
  | { readonly kind: "STOPPING" };

// 各スライスへ渡す狭い中介契約。全可変状態とタイマーハンドルの単一所有は BrowserService facade（docs/domain/browser.md §7 裁定 2）。
export interface BrowserRuntimeKernel {
  readonly deps: BrowserServiceDeps;
  isStarted(): boolean;
  isStopping(): boolean;
  isRestarting(): boolean;
  isMonitoringPaused(): boolean;
  markStarting(): void;
  markRunning(): void;
  beginRestart(): void;
  endRestart(): void;
  pulseProc(): ManagedProcess | null;
  setPulseProc(proc: ManagedProcess | null): void;
  xvfbProc(): ManagedProcess | null;
  setXvfbProc(proc: ManagedProcess | null): void;
  openboxProc(): ManagedProcess | null;
  setOpenboxProc(proc: ManagedProcess | null): void;
  chromeProc(): ManagedProcess | null;
  setChromeProc(proc: ManagedProcess | null): void;
  chromeBinary(): string | null;
  setChromeBinary(path: string): void;
  viewport(): AlignedDimensions;
  displayScaleValue(): number;
  setDisplayScaleValue(value: number): void;
  pageInfo(): BrowserPageInfo;
  setPageInfo(info: BrowserPageInfo): void;
  appliedUserAgentKey(): string | null;
  setAppliedUserAgentKey(key: string | null): void;
  lastUaReloadUrl(): string | null;
  setLastUaReloadUrl(url: string | null): void;
  enqueueUserAgentSync<T>(task: () => Promise<T>): Promise<T>;
  scheduleCdpReconnect(): void;
  clearCdpReconnectTimer(): void;
  scheduleCrashRestart(lifetimeMs: number): void;
  clearCrashRestartTimer(): void;
  schedulePageRefetch(delayMs: number): void;
  clearPageRefetchTimer(): void;
  startMonitorTimer(): void;
  stopMonitorTimer(): void;
  stop(): Promise<void>;
  connectCdpAndInitialize(): Promise<void>;
  launchChromeProcess(): Promise<void>;
  pollPageInfoOnce(syncUserAgent?: boolean): Promise<void>;
  handlePageNavigationEvent(event: PageNavigationEvent): void;
  terminateProcess(proc: ManagedProcess | null): Promise<void>;
  waitClockMs(delayMs: number): Promise<void>;
}
