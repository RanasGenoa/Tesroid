import { isAllowedNavigationUrl } from "@tesroid/shared";
import type { BrowserRuntimeKernel } from "./browser-kernel.js";
import { syncUserAgentOnCrossDomainNavigation } from "./browser-user-agent.js";
import type { BrowserPageInfo, PageNavigationEvent } from "./ports.js";

// SPA（navigatedWithinDocument）ではタイトル後更新が一般的なため、URL 即時同期後に一度だけ遅延再取得する。
const PAGE_TITLE_REFETCH_DELAY_MS = 400;

// 仕様 06 §2.4: 遷移イベントで即時に URL・タイトルを評価する。SPA 遷移はタイトル後更新が一般的なため
// 即時同期に加え 400 ms 後に一度だけ再取得する。
export function handlePageNavigationEvent(
  k: BrowserRuntimeKernel,
  event: PageNavigationEvent,
): void {
  void k.pollPageInfoOnce(event === "frameNavigated");
  if (event === "navigatedWithinDocument") {
    k.schedulePageRefetch(PAGE_TITLE_REFETCH_DELAY_MS);
  }
}

export async function pollPageInfoOnce(
  k: BrowserRuntimeKernel,
  syncUserAgent = false,
): Promise<void> {
  if (k.isMonitoringPaused() || k.isStopping() || k.isRestarting()) {
    return;
  }
  if (!k.deps.cdp.isConnected()) {
    k.scheduleCdpReconnect();
    return;
  }
  try {
    const info = await k.deps.cdp.getPageInfo();
    const prev = k.pageInfo();
    const allowFileUrl = k.deps.config.allowFileUrl === true;
    const safeUrl =
      info.url !== null && isAllowedNavigationUrl(info.url, { allowFileUrl }) ? info.url : prev.url;
    const next: BrowserPageInfo = {
      url: safeUrl,
      title: info.title,
    };
    const changed = next.url !== prev.url || next.title !== prev.title;
    k.setPageInfo(next);
    if (changed) {
      k.deps.onPageInfoChanged?.(next);
    }
    if (syncUserAgent && safeUrl !== null) {
      await syncUserAgentOnCrossDomainNavigation(k, safeUrl);
    }
  } catch {
    if (!k.deps.cdp.isConnected()) {
      k.scheduleCdpReconnect();
    }
  }
}
