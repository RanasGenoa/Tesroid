import type { AlignedDimensions } from "@tesroid/shared";
import type { ManagedProcess } from "../../infra/index.js";
import type { BrowserServiceDeps } from "./browser-service.js";
import type { BrowserPageInfo, PageNavigationEvent } from "./ports.js";

// 各スライスへ渡す狭い中介契約。全可変状態とタイマーハンドルの単一所有は BrowserService facade（docs/domain/browser.md §7 裁定 2）。
export interface BrowserRuntimeKernel {
  readonly deps: BrowserServiceDeps;
  isStarted(): boolean;
  isStopping(): boolean;
  isRestarting(): boolean;
  isMonitoringPaused(): boolean;
  setStarted(value: boolean): void;
  setStopping(value: boolean): void;
  setRestarting(value: boolean): void;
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
  pollPageInfoOnce(): Promise<void>;
  handlePageNavigationEvent(event: PageNavigationEvent): void;
  terminateProcess(proc: ManagedProcess | null): Promise<void>;
  waitClockMs(delayMs: number): Promise<void>;
}
