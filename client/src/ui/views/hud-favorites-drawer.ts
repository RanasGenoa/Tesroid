import type { AppState } from "../../state/index.js";
import { el, touchButton } from "../dom.js";
import { escapeHtml } from "../escape.js";
import { showToast } from "../toast-view.js";
import type { HudBarKernel } from "./hud-bar-kernel.js";

export function buildFavoritesDrawer(k: HudBarKernel, doc: Document, state: AppState): HTMLElement {
  const drawer = el(doc, "div", {
    className: "hud-drawer",
    attrs: { "data-testid": "drawer-favorites" },
  });

  const isStandby = state.role === "SECONDARY_STANDBY";
  const favorites = state.settings?.favorites ?? [];

  const actions = el(doc, "div", { className: "favorites-drawer-actions" }, [
    touchButton(
      doc,
      "＋ 現在のページを追加",
      () => {
        void k.addCurrentPage(state, favorites);
      },
      {
        className: "btn btn--primary",
        disabled: isStandby || state.settings === null,
        attrs: { "data-action": "favorites-add-current" },
      },
    ),
    touchButton(
      doc,
      "編集 / 管理",
      () => {
        k.store.closeDrawer();
        k.store.openSettingsWithAuthCheck();
      },
      { className: "btn", attrs: { "data-action": "favorites-manage" } },
    ),
    touchButton(
      doc,
      "閉じる",
      () => {
        k.store.closeDrawer();
      },
      { className: "btn", attrs: { "data-action": "drawer-close" } },
    ),
  ]);

  drawer.appendChild(actions);

  const favoriteError = k.favoriteError();
  if (favoriteError !== null) {
    drawer.appendChild(
      el(doc, "div", {
        className: "error-banner",
        text: favoriteError,
        attrs: { "data-testid": "favorites-drawer-error" },
      }),
    );
  }

  const list = el(doc, "div", { className: "favorites-drawer-list" });
  if (favorites.length === 0) {
    // 空リストは破線ガイドで追加方法を示す（仕様 07 AC-07A）。
    list.appendChild(
      el(doc, "div", {
        className: "hud-favorites-empty",
        text: "お気に入りが登録されていません。「編集 / 管理」または「現在のページを追加」から追加できます。",
      }),
    );
  }
  for (const fav of favorites) {
    const btn = touchButton(
      doc,
      "",
      () => {
        k.store.navigateToUrl(fav.url);
        showToast(doc, `「${fav.title}」を開いています`, "info", 1_800);
        k.store.closeDrawer();
      },
      {
        className: fav.isHome ? "btn hud-favorite-item is-home" : "btn hud-favorite-item",
        disabled: isStandby,
        attrs: { "data-testid": `hud-favorite-${fav.id}` },
      },
    );
    const safeTitle = escapeHtml(fav.title);
    const safeHost = escapeHtml(hostOf(fav.url));
    btn.innerHTML = fav.isHome
      ? `<span class="hud-favorite-item-main"><span class="hud-favorite-title">${safeTitle}</span><span class="hud-favorite-home-badge">ホーム</span></span><span class="hud-favorite-host">${safeHost}</span>`
      : `<span class="hud-favorite-item-main"><span class="hud-favorite-title">${safeTitle}</span></span><span class="hud-favorite-host">${safeHost}</span>`;
    list.appendChild(btn);
  }
  drawer.appendChild(list);

  return drawer;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}
