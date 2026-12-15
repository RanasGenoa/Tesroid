import { resolveEffectiveUserAgent, resolveHomeUrl } from "@tesroid/shared";
import type { BrowserRuntimeKernel } from "./browser-kernel.js";

function computeUserAgentKey(presetId: string, userAgent: string): string {
  return `${presetId}:${userAgent}`;
}

async function applyUserAgentForUrlUnqueued(
  k: BrowserRuntimeKernel,
  url: string,
  options?: { readonly force?: boolean },
): Promise<{ readonly changed: boolean; readonly isDefault: boolean }> {
  if (!k.deps.cdp.isConnected()) {
    return { changed: false, isDefault: true };
  }
  const resolved = resolveEffectiveUserAgent(url, k.deps.settings.getCurrent());
  const nextKey = computeUserAgentKey(resolved.presetId, resolved.userAgent);
  if (!options?.force && k.appliedUserAgentKey() === nextKey) {
    return { changed: false, isDefault: resolved.isDefault };
  }
  await k.deps.cdp.setUserAgentOverride(resolved.cdpOverride);
  k.setAppliedUserAgentKey(nextKey);
  return { changed: true, isDefault: resolved.isDefault };
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export function applyUserAgentForUrl(
  k: BrowserRuntimeKernel,
  url: string,
  options?: { readonly force?: boolean },
): Promise<boolean> {
  return k.enqueueUserAgentSync(async () => {
    const result = await applyUserAgentForUrlUnqueued(k, url, options);
    return result.changed;
  });
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export function syncUserAgentOnInitialConnect(k: BrowserRuntimeKernel): Promise<void> {
  return k.enqueueUserAgentSync(async () => {
    const settings = k.deps.settings.getCurrent();
    const allowFileUrl = k.deps.config.allowFileUrl === true;
    const targetUrl = k.pageInfo().url ?? resolveHomeUrl(settings.favorites, { allowFileUrl });
    const result = await applyUserAgentForUrlUnqueued(k, targetUrl, { force: true });
    // Chrome は --user-agent= を付けずに起動するため、初期ページが非 default UA の場合は
    // CDP オーバーライド直後に 1 回リロードして初回表示から整合した UA / Client Hints を適用する。
    if (result.changed && !result.isDefault && k.deps.cdp.isConnected()) {
      k.setLastUaReloadUrl(targetUrl);
      await k.deps.cdp.reload();
    }
  });
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export function applyUserAgentSettingsLive(k: BrowserRuntimeKernel): Promise<void> {
  return k.enqueueUserAgentSync(async () => {
    if (!k.deps.cdp.isConnected()) {
      return;
    }
    const settings = k.deps.settings.getCurrent();
    const allowFileUrl = k.deps.config.allowFileUrl === true;
    const currentUrl = k.pageInfo().url ?? resolveHomeUrl(settings.favorites, { allowFileUrl });
    const result = await applyUserAgentForUrlUnqueued(k, currentUrl);
    if (result.changed && k.deps.cdp.isConnected()) {
      k.setLastUaReloadUrl(currentUrl);
      await k.deps.cdp.reload();
    }
  });
}

// Spec: docs/specs/06-browser-input-cdp.md#2.6
export function syncUserAgentOnCrossDomainNavigation(
  k: BrowserRuntimeKernel,
  url: string,
): Promise<void> {
  return k.enqueueUserAgentSync(async () => {
    if (!k.deps.cdp.isConnected()) {
      return;
    }
    const result = await applyUserAgentForUrlUnqueued(k, url);
    if (!result.changed) {
      return;
    }
    // 同一 URL に対する重複リロードを抑止するループガード（仕様 06 AC-24）。
    if (k.lastUaReloadUrl() === url) {
      return;
    }
    k.setLastUaReloadUrl(url);
    await k.deps.cdp.reload();
  });
}
