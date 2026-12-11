import {
  type AlignedDimensions,
  clampDisplayScale,
  isAllowedHttpUrl,
  type SpecialKey,
  type TouchFrame,
} from "@tesroid/shared";
import type {
  Clock,
  ManagedProcess,
  ProcessRunner,
  ProcessTreeController,
  TimerHandle,
} from "../../infra/index.js";
import type { SettingsRepository } from "../settings/ports.js";
import { connectCdpAndInitialize, handleCrashRestart, restartChromeOnly } from "./browser-cdp.js";
import type { BrowserLifecycleState, BrowserRuntimeKernel } from "./browser-kernel.js";
import { handlePageNavigationEvent, pollPageInfoOnce } from "./browser-page-monitor.js";
import {
  launchChromeProcess,
  startBrowser,
  terminateAllProcesses,
  terminateProcess,
} from "./browser-processes.js";
import { applyUserAgentForUrl, applyUserAgentSettingsLive } from "./browser-user-agent.js";
import type { BrowserInputRouter, DroppedInputKind } from "./input-router.js";
import { buildCombinedPageInitScript } from "./page-scripts.js";
import type {
  BrowserControlPort,
  BrowserLaunchConfig,
  BrowserPageInfo,
  CdpClientPort,
} from "./ports.js";

const CDP_RECONNECT_INTERVAL_MS = 2_000;
const CHROME_CRASH_RESTART_DELAY_MS = 2_000;
const CHROME_FAST_EXIT_WINDOW_MS = 1_000;
const PAGE_MONITOR_INTERVAL_MS = 3_000;

export interface BrowserServiceDeps {
  readonly clock: Clock;
  readonly settings: SettingsRepository;
  readonly processRunner: ProcessRunner;
  readonly processTree: ProcessTreeController;
  readonly cdp: CdpClientPort;
  readonly inputRouter: BrowserInputRouter;
  readonly config: Omit<BrowserLaunchConfig, "initialUrl" | "timezone">;
  readonly onPageInfoChanged?: (info: BrowserPageInfo) => void;
  readonly onDroppedInput?: (kind: DroppedInputKind, reason: string) => void;
}

export class BrowserService implements BrowserControlPort {
  private readonly deps: BrowserServiceDeps;
  private pulseProc: ManagedProcess | null = null;
  private xvfbProc: ManagedProcess | null = null;
  private openboxProc: ManagedProcess | null = null;
  private chromeProc: ManagedProcess | null = null;

  private viewport: AlignedDimensions;
  private displayScale: number;
  private currentPageInfo: BrowserPageInfo = { url: null, title: null };
  private appliedUserAgentKey: string | null = null;
  private lastUaReloadUrl: string | null = null;
  private uaSyncChain: Promise<void> = Promise.resolve();
  private chromeBinary: string | null = null;

  private lifecycle: BrowserLifecycleState = { kind: "IDLE" };
  private monitoringPaused = false;

  private monitorTimer: TimerHandle | null = null;
  private pageRefetchTimer: TimerHandle | null = null;
  private cdpReconnectTimer: TimerHandle | null = null;
  private crashRestartTimer: TimerHandle | null = null;
  private readonly kernel: BrowserRuntimeKernel;

  // Spec: docs/specs/06-browser-input-cdp.md#2.1
  constructor(deps: BrowserServiceDeps) {
    this.deps = deps;
    this.viewport = deps.config.viewport;
    this.displayScale = clampDisplayScale(deps.settings.getCurrent().stream.displayScale);
    this.kernel = {
      deps,
      isStarted: () => this.isStarted(),
      isStopping: () => this.isStopping(),
      isRestarting: () => this.isRestarting(),
      isMonitoringPaused: () => this.monitoringPaused,
      markStarting: () => {
        this.lifecycle = { kind: "STARTING" };
      },
      markRunning: () => {
        if (this.lifecycle.kind !== "STOPPING") {
          this.lifecycle = { kind: "RUNNING" };
        }
      },
      beginRestart: () => {
        if (this.lifecycle.kind !== "STOPPING") {
          const previousKind =
            this.lifecycle.kind === "RUNNING" ||
            (this.lifecycle.kind === "FROZEN" && this.lifecycle.previousKind === "RUNNING")
              ? "RUNNING"
              : "IDLE";
          this.lifecycle = { kind: "RESTARTING", previousKind };
        }
      },
      endRestart: () => {
        if (this.lifecycle.kind === "RESTARTING") {
          this.lifecycle = { kind: this.lifecycle.previousKind };
        }
      },
      pulseProc: () => this.pulseProc,
      setPulseProc: (proc) => {
        this.pulseProc = proc;
      },
      xvfbProc: () => this.xvfbProc,
      setXvfbProc: (proc) => {
        this.xvfbProc = proc;
      },
      openboxProc: () => this.openboxProc,
      setOpenboxProc: (proc) => {
        this.openboxProc = proc;
      },
      chromeProc: () => this.chromeProc,
      setChromeProc: (proc) => {
        this.chromeProc = proc;
      },
      chromeBinary: () => this.chromeBinary,
      setChromeBinary: (value) => {
        this.chromeBinary = value;
      },
      viewport: () => this.viewport,
      displayScaleValue: () => this.displayScale,
      setDisplayScaleValue: (value) => {
        this.displayScale = value;
      },
      pageInfo: () => this.currentPageInfo,
      setPageInfo: (info) => {
        this.currentPageInfo = info;
      },
      appliedUserAgentKey: () => this.appliedUserAgentKey,
      setAppliedUserAgentKey: (key) => {
        this.appliedUserAgentKey = key;
      },
      lastUaReloadUrl: () => this.lastUaReloadUrl,
      setLastUaReloadUrl: (url) => {
        this.lastUaReloadUrl = url;
      },
      enqueueUserAgentSync: <T>(task: () => Promise<T>): Promise<T> => {
        const run = this.uaSyncChain.then(task, task);
        this.uaSyncChain = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      },
      scheduleCdpReconnect: () => this.scheduleCdpReconnect(),
      clearCdpReconnectTimer: () => this.clearCdpReconnectTimer(),
      scheduleCrashRestart: (lifetimeMs: number) => this.scheduleCrashRestart(lifetimeMs),
      clearCrashRestartTimer: () => this.clearCrashRestartTimer(),
      schedulePageRefetch: (delayMs: number) => this.schedulePageRefetch(delayMs),
      clearPageRefetchTimer: () => this.clearPageRefetchTimer(),
      startMonitorTimer: () => this.startMonitorTimer(),
      stopMonitorTimer: () => this.stopMonitorTimer(),
      stop: () => this.stop(),
      connectCdpAndInitialize: () => connectCdpAndInitialize(this.kernel),
      launchChromeProcess: () => launchChromeProcess(this.kernel),
      pollPageInfoOnce: (syncUserAgent) => pollPageInfoOnce(this.kernel, syncUserAgent),
      handlePageNavigationEvent: (event) => handlePageNavigationEvent(this.kernel, event),
      terminateProcess: (proc) => terminateProcess(this.kernel, proc),
      waitClockMs: (delayMs) => this.waitClockMs(delayMs),
    };
  }

  start(): Promise<void> {
    return startBrowser(this.kernel);
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.5
  async stop(): Promise<void> {
    this.lifecycle = { kind: "STOPPING" };
    this.clearAllTimers();
    this.deps.inputRouter.dispose();

    try {
      this.deps.cdp.setPageEventListener(null);
      await this.deps.cdp.disconnect();
    } catch {
      // Ignore disconnect errors during shutdown.
    }

    await terminateAllProcesses(this.kernel);
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.5
  async freezeTree(): Promise<void> {
    this.setMonitoringPaused(true);
    await this.deps.inputRouter.resetActiveTouches();
    const pid = this.chromeProc?.pid ?? null;
    if (pid !== null) {
      await this.deps.processTree.freezeTree(pid);
    }
    if (this.lifecycle.kind === "STOPPING") {
      return;
    }
    const previousKind =
      this.lifecycle.kind === "FROZEN"
        ? this.lifecycle.previousKind
        : this.lifecycle.kind === "RUNNING"
          ? "RUNNING"
          : "IDLE";
    const pendingViewportSync =
      this.lifecycle.kind === "FROZEN" ? this.lifecycle.pendingViewportSync : false;
    this.lifecycle = { kind: "FROZEN", previousKind, pendingViewportSync };
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.5
  async resumeTree(): Promise<void> {
    const pid = this.chromeProc?.pid ?? null;
    if (pid !== null) {
      await this.deps.processTree.resumeTree(pid);
    }
    const frozen = this.lifecycle.kind === "FROZEN" ? this.lifecycle : null;
    if (frozen !== null) {
      this.lifecycle = { kind: frozen.previousKind };
    }
    if (frozen?.pendingViewportSync && this.deps.cdp.isConnected()) {
      await this.deps.cdp.setWindowBounds(this.viewport);
    }
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.4
  setMonitoringPaused(paused: boolean): void {
    this.monitoringPaused = paused;
    if (paused) {
      this.stopMonitorTimer();
    } else if (this.isStarted() && !this.isStopping()) {
      this.startMonitorTimer();
    }
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.4
  getCurrentPageInfo(): BrowserPageInfo {
    return this.currentPageInfo;
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.1
  async navigate(url: string): Promise<void> {
    if (!isAllowedHttpUrl(url)) {
      throw new Error(`Rejected non-HTTP(S) navigation URL: ${url}`);
    }
    if (!this.deps.cdp.isConnected()) {
      this.deps.onDroppedInput?.("navigate", "cdp_disconnected");
      return;
    }
    this.lastUaReloadUrl = null;
    try {
      // 仕様 06 §2.6: 初回リクエストから対象 UA を適用するため Page.navigate の前に切り替える。
      await applyUserAgentForUrl(this.kernel, url);
      await this.deps.cdp.navigate(url);
    } catch (error) {
      // 仕様 06 AC-19: プロセス終了を伴わないハングレンダラは再起動予定で自己修復する。
      this.deps.onDroppedInput?.("navigate", "cdp_navigate_failed");
      this.scheduleCrashRestart(CHROME_CRASH_RESTART_DELAY_MS);
      throw error;
    }
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  async goBack(): Promise<void> {
    if (!this.deps.cdp.isConnected()) {
      this.deps.onDroppedInput?.("navigation", "cdp_disconnected");
      return;
    }
    await this.deps.cdp.goBack();
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  async goForward(): Promise<void> {
    if (!this.deps.cdp.isConnected()) {
      this.deps.onDroppedInput?.("navigation", "cdp_disconnected");
      return;
    }
    await this.deps.cdp.goForward();
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  async reload(): Promise<void> {
    if (!this.deps.cdp.isConnected()) {
      this.deps.onDroppedInput?.("navigation", "cdp_disconnected");
      return;
    }
    await this.deps.cdp.reload();
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.4
  async toggleFullscreen(): Promise<void> {
    if (!this.deps.cdp.isConnected()) {
      this.deps.onDroppedInput?.("fullscreen", "cdp_disconnected");
      return;
    }
    await this.deps.cdp.evaluate("globalThis.__tesroidToggleFullscreen?.()");
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.4
  async setDisplayScale(scale: number): Promise<void> {
    const clamped = clampDisplayScale(scale);
    this.displayScale = clamped;
    if (!this.deps.cdp.isConnected()) {
      return;
    }
    await this.deps.cdp.setPageInitScript(buildCombinedPageInitScript({ displayScale: clamped }));
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.6
  async applyUserAgentSettings(): Promise<void> {
    await applyUserAgentSettingsLive(this.kernel);
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.3
  async resizeViewport(dimensions: AlignedDimensions): Promise<void> {
    this.viewport = dimensions;
    if (this.lifecycle.kind === "FROZEN") {
      // SIGSTOP 凍結中の Chrome は CDP に応答できないため、resumeTree() まで適用を保留する（仕様 10 AC-08）。
      this.lifecycle = { ...this.lifecycle, pendingViewportSync: true };
      return;
    }
    if (!this.deps.cdp.isConnected()) {
      return;
    }
    // 物理ウィンドウのみ同一寸法を適用し、Emulation オーバーライドによる VAAPI 共有画像競合を防ぐ（仕様 06 AC-21）。
    await this.deps.cdp.setWindowBounds(dimensions);
  }

  getCurrentViewport(): AlignedDimensions {
    return this.viewport;
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  async injectTouch(frame: TouchFrame): Promise<void> {
    await this.deps.inputRouter.dispatchTouch(frame);
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  async injectText(text: string): Promise<void> {
    await this.deps.inputRouter.dispatchText(text);
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  async injectKey(key: SpecialKey): Promise<void> {
    await this.deps.inputRouter.dispatchKey(key);
  }

  private isStarted(): boolean {
    return this.lifecycle.kind === "RUNNING" || this.lifecycle.kind === "FROZEN";
  }

  private isStopping(): boolean {
    return this.lifecycle.kind === "STOPPING";
  }

  private isRestarting(): boolean {
    return this.lifecycle.kind === "RESTARTING";
  }

  private waitClockMs(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      this.deps.clock.setTimeout(resolve, delayMs);
    });
  }

  restartBrowser(): Promise<void> {
    return restartChromeOnly(this.kernel);
  }

  private scheduleCrashRestart(lifetimeMs: number): void {
    this.clearCrashRestartTimer();
    // 仕様 06 AC-17: 起動 1 秒以内の即死は即再試行、それ以降は 2,000 ms バックオフ。
    const delayMs = lifetimeMs < CHROME_FAST_EXIT_WINDOW_MS ? 0 : CHROME_CRASH_RESTART_DELAY_MS;
    this.crashRestartTimer = this.deps.clock.setTimeout(() => {
      this.crashRestartTimer = null;
      if (this.isStopping() || this.isRestarting()) {
        return;
      }
      void handleCrashRestart(this.kernel);
    }, delayMs);
  }

  private scheduleCdpReconnect(): void {
    if (this.isStopping() || this.cdpReconnectTimer !== null) {
      return;
    }
    this.cdpReconnectTimer = this.deps.clock.setTimeout(() => {
      this.cdpReconnectTimer = null;
      if (!this.isStopping() && !this.isRestarting() && !this.deps.cdp.isConnected()) {
        void connectCdpAndInitialize(this.kernel);
      }
    }, CDP_RECONNECT_INTERVAL_MS);
  }

  private startMonitorTimer(): void {
    if (this.monitorTimer !== null || this.monitoringPaused || this.isStopping()) {
      return;
    }
    this.monitorTimer = this.deps.clock.setInterval(() => {
      void pollPageInfoOnce(this.kernel);
    }, PAGE_MONITOR_INTERVAL_MS);
  }

  private stopMonitorTimer(): void {
    if (this.monitorTimer !== null) {
      this.deps.clock.clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    this.clearPageRefetchTimer();
  }

  private schedulePageRefetch(delayMs: number): void {
    this.clearPageRefetchTimer();
    if (this.isStopping() || this.monitoringPaused) {
      return;
    }
    this.pageRefetchTimer = this.deps.clock.setTimeout(() => {
      this.pageRefetchTimer = null;
      void pollPageInfoOnce(this.kernel);
    }, delayMs);
  }

  private clearPageRefetchTimer(): void {
    if (this.pageRefetchTimer !== null) {
      this.deps.clock.clearTimeout(this.pageRefetchTimer);
      this.pageRefetchTimer = null;
    }
  }

  private clearCdpReconnectTimer(): void {
    if (this.cdpReconnectTimer !== null) {
      this.deps.clock.clearTimeout(this.cdpReconnectTimer);
      this.cdpReconnectTimer = null;
    }
  }

  private clearCrashRestartTimer(): void {
    if (this.crashRestartTimer !== null) {
      this.deps.clock.clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.stopMonitorTimer();
    this.clearPageRefetchTimer();
    this.clearCdpReconnectTimer();
    this.clearCrashRestartTimer();
  }
}
