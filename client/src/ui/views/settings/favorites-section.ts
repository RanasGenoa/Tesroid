import {
  addFavorite,
  DEFAULT_USER_AGENT_SETTINGS,
  type FavoriteItem,
  removeFavorite,
  setHomeFavorite,
  type UserAgentSettings,
  validateFavorites,
} from "@tesroid/shared";
import { el, svgIconButton, touchButton } from "../../dom.js";
import { escapeHtml } from "../../escape.js";
import { ICONS } from "../../icons.js";
import type { BrowserTabState } from "./browser-tab.js";
import type { SettingsTabContext } from "./context.js";
import {
  buildUserAgentPickerOptions,
  GLOBAL_FOLLOW_PICKER_VALUE,
  getUserAgentPresetLabel,
} from "./user-agent-section.js";

function favIconButton(
  doc: Document,
  ariaLabel: string,
  iconSvg: string,
  onClick: () => void,
  options?: {
    readonly className?: string;
    readonly disabled?: boolean;
    readonly attrs?: Readonly<Record<string, string>>;
  },
): HTMLButtonElement {
  return svgIconButton(doc, ariaLabel, iconSvg, onClick, {
    ...options,
    className: options?.className ?? "btn fav-icon-btn",
  });
}

export async function persistFavorites(
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  nextFavorites: readonly FavoriteItem[],
): Promise<boolean> {
  tab.error = null;
  const ok = await ctx.store.saveSettings({ favorites: nextFavorites });
  if (!ok) {
    tab.error = ctx.store.getState().errorBanner ?? "お気に入りの保存に失敗しました";
    ctx.rerender();
    return false;
  }
  return true;
}

export async function handleAddFavorite(
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  favorites: readonly FavoriteItem[],
  title: string,
  url: string,
  userAgentPresetId?: string | null,
): Promise<void> {
  const id = `fav-${ctx.clock.nowMs()}-${Math.random().toString(36).slice(2, 6)}`;
  const normalizedUa =
    userAgentPresetId !== undefined && userAgentPresetId !== null && userAgentPresetId !== ""
      ? userAgentPresetId
      : undefined;
  const allowFileUrl = ctx.store.getState().systemStatus?.allowFileUrl === true;
  const result = addFavorite(
    favorites,
    {
      id,
      title,
      url,
      ...(normalizedUa !== undefined ? { userAgentPresetId: normalizedUa } : {}),
    },
    { allowFileUrl },
  );
  if (!result.ok) {
    tab.error = result.message;
    ctx.rerender();
    return;
  }
  const ok = await persistFavorites(ctx, tab, result.value);
  if (ok) {
    tab.newFavTitleDraft = "";
    tab.newFavUrlDraft = "";
    tab.newFavUaPresetId = null;
  }
}

export async function handleSaveEditedFavorite(
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  favorites: readonly FavoriteItem[],
  targetId: string,
): Promise<void> {
  const normalizedUa =
    tab.editingFavUaPresetId !== null && tab.editingFavUaPresetId !== ""
      ? tab.editingFavUaPresetId
      : undefined;
  const updated = favorites.map((item) => {
    if (item.id !== targetId) {
      return item;
    }
    const nextItem: FavoriteItem = {
      id: item.id,
      title: tab.editingFavTitle,
      url: tab.editingFavUrl,
      isHome: item.isHome,
      ...(normalizedUa !== undefined ? { userAgentPresetId: normalizedUa } : {}),
    };
    return nextItem;
  });
  const allowFileUrl = ctx.store.getState().systemStatus?.allowFileUrl === true;
  const validation = validateFavorites(updated, { allowFileUrl });
  if (!validation.ok) {
    tab.error = validation.message;
    ctx.rerender();
    return;
  }
  const ok = await persistFavorites(ctx, tab, validation.value);
  if (ok) {
    tab.editingFavId = null;
    tab.editingFavUaPresetId = null;
    ctx.rerender();
  }
}

export async function moveFavorite(
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  favorites: readonly FavoriteItem[],
  index: number,
  delta: -1 | 1,
): Promise<void> {
  const targetIndex = index + delta;
  if (targetIndex < 0 || targetIndex >= favorites.length) {
    return;
  }
  const next = [...favorites];
  const currentItem = next[index];
  const swapItem = next[targetIndex];
  if (currentItem === undefined || swapItem === undefined) {
    return;
  }
  next[index] = swapItem;
  next[targetIndex] = currentItem;
  await persistFavorites(ctx, tab, next);
}

export function renderFavoriteRow(
  doc: Document,
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  favorites: readonly FavoriteItem[],
  fav: FavoriteItem,
  index: number,
  isStandby: boolean,
  uaSettings: UserAgentSettings = DEFAULT_USER_AGENT_SETTINGS,
): HTMLElement {
  const meta = el(doc, "div", { className: "favorite-meta" });
  const titleSpan = el(doc, "strong");
  const safeTitle = escapeHtml(fav.title);
  const homeBadge = fav.isHome ? ' <span class="home-badge">ホーム</span>' : "";
  const uaBadge =
    fav.userAgentPresetId !== undefined && fav.userAgentPresetId !== null
      ? ` <span class="ua-badge" data-testid="fav-ua-badge-${escapeHtml(fav.id)}">UA: ${escapeHtml(getUserAgentPresetLabel(uaSettings, fav.userAgentPresetId, true))}</span>`
      : "";
  titleSpan.innerHTML = `${safeTitle}${homeBadge}${uaBadge}`;
  const urlSpan = el(doc, "span", { className: "favorite-url" });
  urlSpan.innerHTML = escapeHtml(fav.url);
  meta.appendChild(titleSpan);
  meta.appendChild(urlSpan);

  const actions = el(doc, "div", { className: "fav-icon-actions" }, [
    favIconButton(
      doc,
      "開く",
      ICONS.arrowRight,
      () => {
        ctx.store.navigateToUrl(fav.url);
      },
      {
        disabled: isStandby,
        attrs: { "data-action": "fav-open", "data-fav-id": fav.id },
      },
    ),
    favIconButton(
      doc,
      "ホームに設定",
      ICONS.home,
      () => {
        void persistFavorites(ctx, tab, setHomeFavorite(favorites, fav.id));
      },
      {
        className: fav.isHome ? "btn fav-icon-btn fav-icon-btn--home-active" : "btn fav-icon-btn",
        disabled: ctx.isReadOnly || fav.isHome,
        attrs: { "data-action": "fav-home", "data-fav-id": fav.id },
      },
    ),
    favIconButton(
      doc,
      "上へ移動",
      ICONS.arrowUp,
      () => {
        void moveFavorite(ctx, tab, favorites, index, -1);
      },
      {
        disabled: ctx.isReadOnly || index === 0,
        attrs: { "data-action": "fav-up", "data-fav-id": fav.id },
      },
    ),
    favIconButton(
      doc,
      "下へ移動",
      ICONS.arrowDown,
      () => {
        void moveFavorite(ctx, tab, favorites, index, 1);
      },
      {
        disabled: ctx.isReadOnly || index === favorites.length - 1,
        attrs: { "data-action": "fav-down", "data-fav-id": fav.id },
      },
    ),
    favIconButton(
      doc,
      "編集",
      ICONS.edit,
      () => {
        tab.editingFavId = fav.id;
        tab.editingFavTitle = fav.title;
        tab.editingFavUrl = fav.url;
        tab.editingFavUaPresetId = fav.userAgentPresetId ?? null;
        tab.error = null;
        ctx.rerender();
      },
      {
        disabled: ctx.isReadOnly,
        attrs: { "data-action": "fav-edit", "data-fav-id": fav.id },
      },
    ),
    favIconButton(
      doc,
      "削除",
      ICONS.trash,
      () => {
        void persistFavorites(ctx, tab, removeFavorite(favorites, fav.id));
      },
      {
        className: "btn fav-icon-btn fav-icon-btn--danger",
        disabled: ctx.isReadOnly,
        attrs: { "data-action": "fav-delete", "data-fav-id": fav.id },
      },
    ),
  ]);

  return el(
    doc,
    "div",
    { className: "favorite-row", attrs: { "data-testid": `favorite-row-${fav.id}` } },
    [meta, actions],
  );
}

export function renderFavoriteEditRow(
  doc: Document,
  ctx: SettingsTabContext,
  tab: BrowserTabState,
  favorites: readonly FavoriteItem[],
  fav: FavoriteItem,
  uaSettings: UserAgentSettings = DEFAULT_USER_AGENT_SETTINGS,
): HTMLElement {
  const titleInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: { type: "text", "data-testid": "fav-edit-title" },
  });
  titleInput.value = tab.editingFavTitle;
  titleInput.addEventListener("input", () => {
    tab.editingFavTitle = titleInput.value;
  });

  const urlInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: { type: "url", "data-testid": "fav-edit-url" },
  });
  urlInput.value = tab.editingFavUrl;
  urlInput.addEventListener("input", () => {
    tab.editingFavUrl = urlInput.value;
  });

  const uaPickerBtn = el(doc, "button", {
    className: "form-picker",
    text: getUserAgentPresetLabel(uaSettings, tab.editingFavUaPresetId, true),
    attrs: { type: "button", "data-testid": "fav-edit-ua-picker" },
  });
  uaPickerBtn.addEventListener("click", () => {
    void ctx
      .openOptionPicker(
        doc,
        "fav-edit-ua",
        "このサイトの User-Agent",
        buildUserAgentPickerOptions(uaSettings, true),
        tab.editingFavUaPresetId ?? GLOBAL_FOLLOW_PICKER_VALUE,
      )
      .then((selected) => {
        if (selected === null) {
          return;
        }
        tab.editingFavUaPresetId = selected === GLOBAL_FOLLOW_PICKER_VALUE ? null : selected;
        ctx.rerender();
      });
  });

  return el(doc, "div", { className: "fav-form-card" }, [
    titleInput,
    urlInput,
    el(doc, "div", { className: "form-field form-field--compact" }, [
      el(doc, "label", { text: "User-Agent" }),
      uaPickerBtn,
    ]),
    el(doc, "div", { className: "row-actions" }, [
      touchButton(
        doc,
        "保存",
        () => {
          void handleSaveEditedFavorite(ctx, tab, favorites, fav.id);
        },
        {
          className: "btn btn--primary btn--sm",
          disabled: ctx.isReadOnly,
          attrs: { "data-action": "fav-edit-save" },
        },
      ),
      touchButton(
        doc,
        "キャンセル",
        () => {
          tab.editingFavId = null;
          tab.editingFavUaPresetId = null;
          tab.error = null;
          ctx.rerender();
        },
        { className: "btn btn--secondary btn--sm", attrs: { "data-action": "fav-edit-cancel" } },
      ),
    ]),
  ]);
}
