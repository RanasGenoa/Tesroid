import { resolveEffectiveUserAgent, resolveHomeUrl } from "@tesroid/shared";
import type { BrowserRuntimeKernel } from "./browser-kernel.js";

function computeUserAgentKey(presetId: string, userAgent: string): string {
  return `${presetId}:${userAgent}`;
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export async function applyUserAgentForUrl(
  k: BrowserRuntimeKernel,
  url: string,
  options?: { readonly force?: boolean },
): Promise<boolean> {
  if (!k.deps.cdp.isConnected()) {
    return false;
  }
  const resolved = resolveEffectiveUserAgent(url, k.deps.settings.getCurrent());
  const nextKey = computeUserAgentKey(resolved.presetId, resolved.userAgent);
  if (!options?.force && k.appliedUserAgentKey() === nextKey) {
    return false;
  }
  await k.deps.cdp.setUserAgentOverride(resolved.cdpOverride);
  k.setAppliedUserAgentKey(nextKey);
  return true;
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export async function syncUserAgentOnInitialConnect(k: BrowserRuntimeKernel): Promise<void> {
  const settings = k.deps.settings.getCurrent();
  const targetUrl = k.pageInfo().url ?? resolveHomeUrl(settings.favorites);
  await applyUserAgentForUrl(k, targetUrl, { force: true });
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export async function applyUserAgentSettingsLive(k: BrowserRuntimeKernel): Promise<void> {
  if (!k.deps.cdp.isConnected()) {
    return;
  }
  const settings = k.deps.settings.getCurrent();
  const currentUrl = k.pageInfo().url ?? resolveHomeUrl(settings.favorites);
  const changed = await applyUserAgentForUrl(k, currentUrl);
  if (changed && k.deps.cdp.isConnected()) {
    k.setLastUaReloadUrl(currentUrl);
    await k.deps.cdp.reload();
  }
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export async function syncUserAgentOnCrossDomainNavigation(
  k: BrowserRuntimeKernel,
  url: string,
): Promise<void> {
  if (!k.deps.cdp.isConnected()) {
    return;
  }
  const changed = await applyUserAgentForUrl(k, url);
  if (!changed) {
    return;
  }
  // 同一 URL に対する重複リロードを抑止するループガード（仕様 06 AC-24）。
  if (k.lastUaReloadUrl() === url) {
    return;
  }
  k.setLastUaReloadUrl(url);
  await k.deps.cdp.reload();
}
