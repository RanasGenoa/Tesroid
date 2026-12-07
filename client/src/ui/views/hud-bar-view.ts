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
import { el, getDoc, svgIconButton, touchButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import { showToast } from "../toast-view.js";
import type { HudBarKernel } from "./hud-bar-kernel.js";
import { buildFavoritesDrawer } from "./hud-favorites-drawer.js";
import { buildKeyboardDrawer } from "./hud-keyboard-drawer.js";
import { buildSignalBadge } from "./hud-signal-badge.js";
import { buildYouTubeSearchForm } from "./hud-youtube-form.js";

function hudIconBtn(
  doc: Document,
  ariaLabel: string,
  iconSvg: string,
  onClick: () => void,
  options?: {
    readonly className?: string;
    readonly attrs?: Readonly<Record<string, string>>;
    readonly disabled?: boolean;
  },
): HTMLButtonElement {
  return svgIconButton(doc, ariaLabel, iconSvg, onClick, {
    ...options,
    className: options?.className ?? "hud-btn hud-icon-btn",
  });
}

function hudPillBtn(
  doc: Document,
  iconSvg: string,
  label: string,
  onClick: () => void,
  options?: {
    readonly className?: string;
    readonly attrs?: Readonly<Record<string, string>>;
    readonly disabled?: boolean;
  },
): HTMLButtonElement {
  const btn = el(
    doc,
    "button",
    {
      className: options?.className ?? "hud-btn hud-pill-btn",
      attrs: {
        type: "button",
        ...(options?.attrs ?? {}),
      },
    },
    [svgSpan(doc, iconSvg), el(doc, "span", { text: label })],
  );
  if (options?.disabled) {
    btn.disabled = true;
  }
  btn.addEventListener("click", onClick);
  return btn;
}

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

    // Left controls (v0.8.0 cyber-instrument cluster)
    const leftGroup = el(doc, "div", {
      className: "hud-group",
      attrs: { "data-testid": "hud-left" },
    });

    leftGroup.appendChild(
      hudIconBtn(
        doc,
        "電源",
        ICONS.power,
        () => {
          this.store.openModal({ kind: "power_control" });
        },
        {
          className: "hud-btn hud-stop-btn",
          attrs: { "data-action": "open-power" },
        },
      ),
    );

    leftGroup.appendChild(el(doc, "span", { className: "hud-divider" }));

    const fpsText = state.hud.isStaticScreen
      ? "静止中"
      : `${Math.round(state.hud.renderedFps)} FPS`;
    const fpsHealthy = state.hud.renderedFps >= targetFps * 0.8;

    const telemetryCluster = el(doc, "div", { className: "hud-telemetry-cluster" }, [
      buildSignalBadge(doc, state),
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
      el(doc, "span", {
        className: state.hud.isStaticScreen
          ? "hud-badge"
          : fpsHealthy
            ? "hud-badge fps--ok"
            : "hud-badge fps--warn",
        text: fpsText,
        attrs: { "data-testid": "hud-fps-badge" },
      }),
    ]);
    leftGroup.appendChild(telemetryCluster);

    leftGroup.appendChild(el(doc, "span", { className: "hud-divider" }));

    leftGroup.appendChild(
      hudPillBtn(
        doc,
        ICONS.zap,
        `${targetFps} FPS`,
        () => {
          void this.store.cycleFps();
        },
        {
          disabled: settings === null,
          attrs: { "data-action": "cycle-fps", "data-testid": "hud-fps-toggle" },
        },
      ),
    );

    leftGroup.appendChild(
      hudPillBtn(
        doc,
        ICONS.signal,
        formatBitrateLabel(currentBitrate),
        () => {
          void this.store.cycleBitrate();
        },
        {
          disabled: settings === null,
          attrs: { "data-action": "cycle-bitrate", "data-testid": "hud-bitrate-toggle" },
        },
      ),
    );

    // Right controls (nav + YouTube search + settings)
    const rightGroup = el(doc, "div", {
      className: "hud-group",
      attrs: { "data-testid": "hud-right" },
    });

    rightGroup.appendChild(
      hudIconBtn(
        doc,
        "キーボード",
        ICONS.keyboard,
        () => {
          this.store.toggleDrawer("keyboard");
        },
        {
          className:
            state.hud.drawer === "keyboard"
              ? "hud-btn hud-icon-btn btn--primary"
              : "hud-btn hud-icon-btn",
          attrs: { "data-action": "toggle-keyboard", "data-testid": "hud-keyboard-btn" },
        },
      ),
    );

    rightGroup.appendChild(
      hudIconBtn(
        doc,
        "戻る",
        ICONS.back,
        () => {
          this.store.navigateBack();
        },
        {
          disabled: isStandby,
          attrs: { "data-action": "history-back" },
        },
      ),
    );

    rightGroup.appendChild(
      hudIconBtn(
        doc,
        "ホームへ戻る",
        ICONS.home,
        () => {
          this.store.navigateHome();
        },
        {
          disabled: isStandby,
          attrs: { "data-action": "navigate-home" },
        },
      ),
    );

    rightGroup.appendChild(
      hudIconBtn(
        doc,
        "お気に入り",
        ICONS.star,
        () => {
          this.store.toggleDrawer("favorites");
        },
        {
          className:
            state.hud.drawer === "favorites"
              ? "hud-btn hud-icon-btn btn--primary"
              : "hud-btn hud-icon-btn",
          attrs: { "data-action": "toggle-favorites", "data-testid": "hud-favorites-btn" },
        },
      ),
    );

    if (state.hud.isYouTubePage) {
      rightGroup.appendChild(el(doc, "span", { className: "hud-divider" }));
      rightGroup.appendChild(buildYouTubeSearchForm(this.kernel, doc, isStandby));
    }

    rightGroup.appendChild(el(doc, "span", { className: "hud-divider" }));

    rightGroup.appendChild(
      hudIconBtn(
        doc,
        "設定",
        ICONS.settings,
        () => {
          this.store.openSettingsWithAuthCheck();
        },
        {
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
