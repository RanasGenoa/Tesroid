import type { AppState } from "../../state/index.js";
import { el, touchButton } from "../dom.js";
import { escapeHtml } from "../escape.js";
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
  for (const fav of favorites) {
    const btn = touchButton(
      doc,
      "",
      () => {
        k.store.navigateToUrl(fav.url);
        k.store.closeDrawer();
      },
      {
        className: "btn",
        disabled: isStandby,
        attrs: { "data-testid": `hud-favorite-${fav.id}` },
      },
    );
    const safeTitle = escapeHtml(fav.title);
    btn.innerHTML = fav.isHome ? `${safeTitle} <span class="home-badge">ホーム</span>` : safeTitle;
    list.appendChild(btn);
  }
  drawer.appendChild(list);

  return drawer;
}
