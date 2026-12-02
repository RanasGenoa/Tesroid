import { addFavorite, DEFAULT_STREAM_SETTINGS, type FavoriteItem } from "@tesroid/shared";
import {
  type AppState,
  type AppStore,
  formatBitrateLabel,
  formatHudModeLabel,
  type HudDrawerState,
  hudModeBadgeModifier,
  isPrimaryAuthorityRole,
} from "../../state/index.js";
import { el, getDoc, iconButton, touchButton } from "../dom.js";
import { showToast } from "../toast-view.js";
import type { HudBarKernel } from "./hud-bar-kernel.js";
import { buildFavoritesDrawer } from "./hud-favorites-drawer.js";
import { buildKeyboardDrawer } from "./hud-keyboard-drawer.js";
import { buildSignalBadge } from "./hud-signal-badge.js";
import { buildYouTubeSearchForm } from "./hud-youtube-form.js";

export class HudBarView {
  private readonly store: AppStore;
  private container: HTMLElement | null = null;
  private lastDrawer: HudDrawerState = "none";
  private keyboardDraft = "";
  private youtubeQueryDraft = "";
  private favoriteError: string | null = null;
  private shouldFocusKeyboard = false;
  private readonly kernel: HudBarKernel;

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  constructor(store: AppStore) {
    this.store = store;
    this.kernel = {
      store,
      keyboardDraft: () => this.keyboardDraft,
      setKeyboardDraft: (value) => {
        this.keyboardDraft = value;
      },
      youtubeQueryDraft: () => this.youtubeQueryDraft,
      setYoutubeQueryDraft: (value) => {
        this.youtubeQueryDraft = value;
      },
      favoriteError: () => this.favoriteError,
      rerender: () => this.render(this.store.getState()),
      addCurrentPage: (state, favorites) => this.handleAddCurrentPage(state, favorites),
    };
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  mount(container: HTMLElement): void {
    this.container = container;
    this.render(this.store.getState());
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  unmount(): void {
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.container = null;
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  render(state: AppState): void {
    if (this.container === null) {
      return;
    }

    if (state.route !== "STREAMING") {
      this.lastDrawer = "none";
      this.favoriteError = null;
      this.container.replaceChildren();
      this.container.className = "hud-bar is-hidden";
      return;
    }

    const doc = getDoc(this.container);
    const prevKbInput = this.container.querySelector('[data-testid="virtual-keyboard-input"]');
    const hadKbFocus = prevKbInput !== null && doc.activeElement === prevKbInput;
    if (
      (state.hud.drawer === "keyboard" && this.lastDrawer !== "keyboard") ||
      (state.hud.drawer === "keyboard" && hadKbFocus)
    ) {
      this.shouldFocusKeyboard = true;
    }
    if (state.hud.drawer !== "favorites") {
      this.favoriteError = null;
    }
    this.lastDrawer = state.hud.drawer;

    this.container.className = state.hud.dimmed ? "hud-bar hud-bar--dimmed" : "hud-bar";

    const barInner = el(doc, "div", {
      className: "hud-bar__inner",
      attrs: { "data-testid": "hud-bar-inner" },
    });

    const isStandby = state.role === "SECONDARY_STANDBY";
    const isPrimary = isPrimaryAuthorityRole(state.role);
    const settings = state.settings;
    const targetFps = settings?.stream.fps ?? DEFAULT_STREAM_SETTINGS.fps;
    const currentBitrate = settings?.stream.videoBitrate ?? DEFAULT_STREAM_SETTINGS.videoBitrate;

    // Left controls (6 items)
    const leftGroup = el(doc, "div", {
      className: "hud-group",
      attrs: { "data-testid": "hud-left" },
    });

    leftGroup.appendChild(
      iconButton(
        doc,
        "電源",
        '<path d="M12 3v9"/><path d="M6.6 6.6a8 8 0 1 0 10.8 0"/>',
        () => {
          this.store.openModal({ kind: "power_control" });
        },
        { className: "hud-btn", attrs: { "data-action": "open-power" } },
      ),
    );

    leftGroup.appendChild(buildSignalBadge(doc, state));

    leftGroup.appendChild(
      touchButton(
        doc,
        formatHudModeLabel(state.hud),
        () => {
          void this.store.requestStreamReset();
        },
        {
          className: `hud-btn hud-live-btn ${hudModeBadgeModifier(state.hud)}`,
          disabled: !isPrimary,
          attrs: { "data-action": "stream-reset", "data-testid": "hud-live-btn" },
        },
      ),
    );

    const fpsText = state.hud.isStaticScreen
      ? "静止中"
      : `${Math.round(state.hud.renderedFps)} FPS`;
    const fpsHealthy = state.hud.renderedFps >= targetFps * 0.8;
    leftGroup.appendChild(
      el(doc, "span", {
        className: state.hud.isStaticScreen
          ? "hud-badge"
          : fpsHealthy
            ? "hud-badge fps--ok"
            : "hud-badge fps--warn",
        text: fpsText,
        attrs: { "data-testid": "hud-fps-badge" },
      }),
    );

    leftGroup.appendChild(
      touchButton(
        doc,
        `${targetFps} FPS`,
        () => {
          void this.store.cycleFps();
        },
        {
          className: "hud-btn",
          disabled: settings === null,
          attrs: { "data-action": "cycle-fps", "data-testid": "hud-fps-toggle" },
        },
      ),
    );

    leftGroup.appendChild(
      touchButton(
        doc,
        formatBitrateLabel(currentBitrate),
        () => {
          void this.store.cycleBitrate();
        },
        {
          className: "hud-btn",
          disabled: settings === null,
          attrs: { "data-action": "cycle-bitrate", "data-testid": "hud-bitrate-toggle" },
        },
      ),
    );

    // Right controls (6 items)
    const rightGroup = el(doc, "div", {
      className: "hud-group",
      attrs: { "data-testid": "hud-right" },
    });

    rightGroup.appendChild(
      iconButton(
        doc,
        "キーボード",
        '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="7" cy="10" r="0.6"/><circle cx="12" cy="10" r="0.6"/><circle cx="17" cy="10" r="0.6"/><path d="M8 14h8"/>',
        () => {
          this.store.toggleDrawer("keyboard");
        },
        {
          className: state.hud.drawer === "keyboard" ? "hud-btn btn--primary" : "hud-btn",
          attrs: { "data-action": "toggle-keyboard", "data-testid": "hud-keyboard-btn" },
        },
      ),
    );

    rightGroup.appendChild(
      iconButton(
        doc,
        "戻る",
        '<path d="M15 6l-6 6 6 6"/>',
        () => {
          this.store.navigateBack();
        },
        {
          className: "hud-btn",
          disabled: isStandby,
          attrs: { "data-action": "history-back" },
        },
      ),
    );

    rightGroup.appendChild(
      iconButton(
        doc,
        "ホームへ戻る",
        '<path d="M4 11l8-7 8 7"/><path d="M6 10v9h12v-9"/>',
        () => {
          this.store.navigateHome();
        },
        {
          className: "hud-btn",
          disabled: isStandby,
          attrs: { "data-action": "navigate-home" },
        },
      ),
    );

    rightGroup.appendChild(
      iconButton(
        doc,
        "お気に入り",
        '<path d="M12 3l2.7 5.6 6.1.8-4.5 4.3 1.1 6-5.4-2.9-5.4 2.9 1.1-6L3.2 9.4l6.1-.8z"/>',
        () => {
          this.store.toggleDrawer("favorites");
        },
        {
          className: state.hud.drawer === "favorites" ? "hud-btn btn--primary" : "hud-btn",
          attrs: { "data-action": "toggle-favorites", "data-testid": "hud-favorites-btn" },
        },
      ),
    );

    if (state.hud.isYouTubePage) {
      rightGroup.appendChild(buildYouTubeSearchForm(this.kernel, doc, isStandby));
    }

    rightGroup.appendChild(
      iconButton(
        doc,
        "設定",
        '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>',
        () => {
          this.store.openSettingsWithAuthCheck();
        },
        {
          className: "hud-btn",
          attrs: { "data-action": "open-settings", "data-testid": "hud-settings-btn" },
        },
      ),
    );

    barInner.appendChild(leftGroup);
    barInner.appendChild(rightGroup);

    const nodes: HTMLElement[] = [barInner];
    if (state.hud.drawer === "keyboard") {
      nodes.push(buildKeyboardDrawer(this.kernel, doc, isStandby));
    } else if (state.hud.drawer === "favorites") {
      nodes.push(buildFavoritesDrawer(this.kernel, doc, state));
    }

    this.container.replaceChildren(...nodes);

    if (this.shouldFocusKeyboard) {
      this.shouldFocusKeyboard = false;
      const kbInput = this.container.querySelector(
        '[data-testid="virtual-keyboard-input"]',
      ) as HTMLInputElement | null;
      kbInput?.focus();
    }
  }

  private async handleAddCurrentPage(
    state: AppState,
    favorites: readonly FavoriteItem[],
  ): Promise<void> {
    const url = state.hud.currentUrl ?? "";
    const title = state.hud.currentTitle?.trim() || url;
    const id = `fav-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const result = addFavorite(favorites, { id, title, url });
    if (!result.ok) {
      this.favoriteError = result.message;
      this.toast(result.message, "error");
      this.render(this.store.getState());
      return;
    }
    this.favoriteError = null;
    const saved = await this.store.saveSettings({ favorites: result.value });
    if (!saved) {
      this.favoriteError = this.store.getState().errorBanner ?? "保存に失敗しました";
      this.toast(this.favoriteError, "error");
      this.render(this.store.getState());
      return;
    }
    this.toast("お気に入りに追加しました", "success");
  }

  private toast(message: string, kind: Parameters<typeof showToast>[2]): void {
    if (this.container === null) {
      return;
    }
    showToast(getDoc(this.container), message, kind);
  }
}
