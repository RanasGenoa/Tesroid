import {
  DEFAULT_FAVORITES,
  DEFAULT_USER_AGENT_SETTINGS,
  isAllowedNavigationUrl,
} from "@tesroid/shared";
import type { AppState } from "../../../state/index.js";
import { el, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import { type SettingsTabContext, TWO_TAP_WINDOW_MS } from "./context.js";
import {
  handleAddFavorite,
  persistFavorites,
  renderFavoriteEditRow,
  renderFavoriteRow,
} from "./favorites-section.js";
import {
  buildUserAgentPickerOptions,
  GLOBAL_FOLLOW_PICKER_VALUE,
  getUserAgentPresetLabel,
  renderUserAgentSection,
} from "./user-agent-section.js";

export interface BrowserTabState {
  directUrlDraft: string;
  newFavTitleDraft: string;
  newFavUrlDraft: string;
  newFavUaPresetId: string | null;
  editingFavId: string | null;
  editingFavTitle: string;
  editingFavUrl: string;
  editingFavUaPresetId: string | null;
  uaManagerExpanded: boolean;
  newPresetNameDraft: string;
  newPresetUaDraft: string;
  editingPresetId: string | null;
  editingPresetName: string;
  editingPresetUa: string;
  error: string | null;
  resetPresetsArmedUntilMs: number | null;
}

export function createBrowserTabState(): BrowserTabState {
  return {
    directUrlDraft: "",
    newFavTitleDraft: "",
    newFavUrlDraft: "",
    newFavUaPresetId: null,
    editingFavId: null,
    editingFavTitle: "",
    editingFavUrl: "",
    editingFavUaPresetId: null,
    uaManagerExpanded: false,
    newPresetNameDraft: "",
    newPresetUaDraft: "",
    editingPresetId: null,
    editingPresetName: "",
    editingPresetUa: "",
    error: null,
    resetPresetsArmedUntilMs: null,
  };
}

export function resetBrowserTabState(tab: BrowserTabState): void {
  tab.directUrlDraft = "";
  tab.newFavTitleDraft = "";
  tab.newFavUrlDraft = "";
  tab.newFavUaPresetId = null;
  tab.editingFavId = null;
  tab.editingFavTitle = "";
  tab.editingFavUrl = "";
  tab.editingFavUaPresetId = null;
  tab.uaManagerExpanded = false;
  tab.newPresetNameDraft = "";
  tab.newPresetUaDraft = "";
  tab.editingPresetId = null;
  tab.editingPresetName = "";
  tab.editingPresetUa = "";
  tab.error = null;
  tab.resetPresetsArmedUntilMs = null;
}

async function handlePresetResetTap(ctx: SettingsTabContext, tab: BrowserTabState): Promise<void> {
  const nowMs = ctx.clock.nowMs();
  if (tab.resetPresetsArmedUntilMs !== null && nowMs <= tab.resetPresetsArmedUntilMs) {
    tab.resetPresetsArmedUntilMs = null;
    await persistFavorites(ctx, tab, DEFAULT_FAVORITES);
    return;
  }
  tab.resetPresetsArmedUntilMs = nowMs + TWO_TAP_WINDOW_MS;
  ctx.rerender();
}

export function renderBrowserTab(
  doc: Document,
  state: AppState,
  ctx: SettingsTabContext,
  tab: BrowserTabState,
): HTMLElement {
  const root = el(doc, "div", {
    className: "settings-stack",
    attrs: { "data-testid": "settings-tab-browser" },
  });
  const favorites = state.settings?.favorites ?? [];
  const uaSettings = state.settings?.userAgent ?? DEFAULT_USER_AGENT_SETTINGS;
  const isStandby = state.role === "SECONDARY_STANDBY";
  const allowFileUrl = state.systemStatus?.allowFileUrl === true;

  if (tab.error !== null) {
    root.appendChild(
      el(doc, "div", {
        className: "error-banner",
        text: tab.error,
        attrs: { "data-testid": "settings-browser-error" },
      }),
    );
  }

  const navInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: {
      type: "url",
      placeholder: allowFileUrl
        ? "任意 URL へ移動 (https://... / file:///...)"
        : "任意 URL へ移動 (https://...)",
      "data-testid": "settings-direct-url-input",
    },
  });
  navInput.value = tab.directUrlDraft;
  navInput.addEventListener("input", () => {
    tab.directUrlDraft = navInput.value;
  });

  root.appendChild(
    el(doc, "div", { className: "settings-section settings-section--compact" }, [
      el(doc, "div", { className: "settings-inline-row" }, [
        navInput,
        touchButton(
          doc,
          "移動",
          () => {
            const trimmed = tab.directUrlDraft.trim();
            if (!isAllowedNavigationUrl(trimmed, { allowFileUrl })) {
              tab.error = allowFileUrl
                ? "有効な http(s):// または file:/// URL を入力してください"
                : "有効な http(s):// URL を入力してください";
              ctx.rerender();
              return;
            }
            tab.error = null;
            ctx.store.navigateToUrl(trimmed);
          },
          {
            className: "btn btn--primary btn--sm",
            disabled: isStandby,
            attrs: { "data-action": "settings-navigate-url" },
          },
        ),
      ]),
    ]),
  );

  root.appendChild(renderUserAgentSection(doc, state, ctx, tab));

  const addTitleInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: {
      type: "text",
      placeholder: "サイト名",
      "data-testid": "settings-fav-add-title",
    },
  });
  addTitleInput.value = tab.newFavTitleDraft;
  addTitleInput.disabled = ctx.isReadOnly;
  addTitleInput.addEventListener("input", () => {
    tab.newFavTitleDraft = addTitleInput.value;
  });

  const addUrlInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: {
      type: "url",
      placeholder: allowFileUrl ? "https://... または file:///..." : "https://...",
      "data-testid": "settings-fav-add-url",
    },
  });
  addUrlInput.value = tab.newFavUrlDraft;
  addUrlInput.disabled = ctx.isReadOnly;
  addUrlInput.addEventListener("input", () => {
    tab.newFavUrlDraft = addUrlInput.value;
  });

  const addUaPickerBtn = el(doc, "button", {
    className: "form-picker",
    text: getUserAgentPresetLabel(uaSettings, tab.newFavUaPresetId, true),
    attrs: {
      type: "button",
      "data-testid": "settings-fav-add-ua-picker",
    },
  });
  addUaPickerBtn.disabled = state.settings === null || ctx.isReadOnly;
  addUaPickerBtn.addEventListener("click", () => {
    void ctx
      .openOptionPicker(
        doc,
        "settings-fav-add-ua",
        "新規お気に入りの User-Agent",
        buildUserAgentPickerOptions(uaSettings, true),
        tab.newFavUaPresetId ?? GLOBAL_FOLLOW_PICKER_VALUE,
      )
      .then((selected) => {
        if (selected === null) {
          return;
        }
        tab.newFavUaPresetId = selected === GLOBAL_FOLLOW_PICKER_VALUE ? null : selected;
        ctx.rerender();
      });
  });

  const listWrap = el(doc, "div", {
    className: "fav-manage-list",
    attrs: { "data-testid": "settings-favorites-list" },
  });

  for (let index = 0; index < favorites.length; index += 1) {
    const fav = favorites[index];
    if (fav === undefined) {
      continue;
    }
    if (tab.editingFavId === fav.id) {
      listWrap.appendChild(renderFavoriteEditRow(doc, ctx, tab, favorites, fav, uaSettings));
    } else {
      listWrap.appendChild(
        renderFavoriteRow(doc, ctx, tab, favorites, fav, index, isStandby, uaSettings),
      );
    }
  }

  const nowMs = ctx.clock.nowMs();
  const isResetArmed =
    tab.resetPresetsArmedUntilMs !== null && nowMs <= tab.resetPresetsArmedUntilMs;

  root.appendChild(
    el(doc, "div", { className: "settings-section settings-section--compact" }, [
      el(doc, "div", { className: "settings-section__head" }, [
        el(doc, "div", { className: "settings-section__title" }, [
          svgSpan(doc, ICONS.star),
          el(doc, "span", { text: `お気に入り (${favorites.length})` }),
        ]),
        el(doc, "div", { className: "settings-head-actions" }, [
          touchButton(
            doc,
            "＋ 現在ページ",
            () => {
              const latestHud = ctx.store.getState().hud;
              void handleAddFavorite(
                ctx,
                tab,
                favorites,
                latestHud.currentTitle?.trim() || latestHud.currentUrl || "",
                latestHud.currentUrl ?? "",
                null,
              );
            },
            {
              className: "btn btn--secondary btn--sm",
              disabled: state.settings === null || ctx.isReadOnly,
              attrs: { "data-action": "settings-fav-add-current" },
            },
          ),
          touchButton(
            doc,
            isResetArmed ? "確定 (初期化)" : "初期化",
            () => {
              void handlePresetResetTap(ctx, tab);
            },
            {
              className: isResetArmed ? "btn btn--danger btn--sm" : "btn btn--warn btn--sm",
              disabled: ctx.isReadOnly,
              attrs: { "data-action": "settings-reset-presets" },
            },
          ),
        ]),
      ]),
      el(doc, "div", { className: "settings-fav-add-row" }, [
        addTitleInput,
        addUrlInput,
        touchButton(
          doc,
          "追加",
          () => {
            void handleAddFavorite(
              ctx,
              tab,
              favorites,
              tab.newFavTitleDraft,
              tab.newFavUrlDraft,
              tab.newFavUaPresetId,
            );
          },
          {
            className: "btn btn--primary btn--sm",
            disabled: state.settings === null || ctx.isReadOnly,
            attrs: { "data-action": "settings-fav-add-manual" },
          },
        ),
      ]),
      el(doc, "div", { className: "settings-fav-ua-row" }, [
        el(doc, "span", { className: "form-label", text: "UA:" }),
        addUaPickerBtn,
      ]),
      listWrap,
    ]),
  );

  return root;
}
