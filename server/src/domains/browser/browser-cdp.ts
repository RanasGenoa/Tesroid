import type { BrowserRuntimeKernel } from "./browser-kernel.js";
import { syncUserAgentOnInitialConnect } from "./browser-user-agent.js";
import { buildCombinedPageInitScript } from "./page-scripts.js";

export async function handleCrashRestart(k: BrowserRuntimeKernel): Promise<void> {
  if (k.isStopping() || k.isRestarting()) {
    return;
  }
  k.beginRestart();
  try {
    await k.deps.inputRouter.resetActiveTouches();
    try {
      await k.deps.cdp.disconnect();
    } catch {
      // Ignore disconnect error after crash.
    }
    await k.launchChromeProcess();
    k.markRunning();
  } finally {
    k.endRestart();
  }
  await k.connectCdpAndInitialize();
}

export async function connectCdpAndInitialize(k: BrowserRuntimeKernel): Promise<void> {
  if (k.isCdpOperationBlocked()) {
    return;
  }
  try {
    await k.deps.cdp.connect(k.deps.config.cdpPort);
    k.clearCdpReconnectTimer();
    k.setAppliedUserAgentKey(null);
    k.setLastUaReloadUrl(null);
    // 仕様 06 §2.4: CDP イベントでの即時同期を主経路とし、3 秒間隔ポーリングはフォールバックとして維持する。
    k.deps.cdp.setPageEventListener((event) => {
      k.handlePageNavigationEvent(event);
    });
    await k.deps.cdp.setPageInitScript(
      buildCombinedPageInitScript({ displayScale: k.displayScaleValue() }),
    );
    // 再接続でも物理ウィンドウを現在ビューポートへ自己修復する（仕様 06 AC-21）。
    await k.deps.cdp.setWindowBounds(k.viewport());
    await syncUserAgentOnInitialConnect(k);
    await k.pollPageInfoOnce();
    if (!k.isMonitoringPaused()) {
      k.startMonitorTimer();
    }
  } catch {
    k.scheduleCdpReconnect();
  }
}

// Spec: docs/specs/06-browser-input-cdp.md#2.5 — Chrome プロセスのみを再起動する saga（facade の restartBrowser() はここへ委譲）。
export async function restartChromeOnly(k: BrowserRuntimeKernel): Promise<void> {
  k.beginRestart();
  k.clearCrashRestartTimer();
  k.clearCdpReconnectTimer();
  k.stopMonitorTimer();
  await k.deps.inputRouter.resetActiveTouches();

  try {
    try {
      await k.deps.cdp.disconnect();
    } catch {
      // Ignore disconnect error before restarting Chrome.
    }

    await k.terminateProcess(k.chromeProc());
    k.setChromeProc(null);

    await k.launchChromeProcess();
    k.markRunning();
  } finally {
    k.endRestart();
  }

  await k.connectCdpAndInitialize();
  if (!k.isMonitoringPaused()) {
    k.startMonitorTimer();
  }
}
