import { addFavorite, DEFAULT_STREAM_SETTINGS, type FavoriteItem } from "@tesroid/shared";
import {
  type AppState,
  type AppStore,
  buildHudModeDisplay,
  formatBitrateLabel,
  formatHudModeLabel,
  type HudDrawerState,
  hudModeBadgeModifier,
  isPrimaryAuthorityRole,
} from "../../state/index.js";
import { el, getDoc, svgIconButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import { showToast } from "../toast-view.js";
import type { HudBarKernel } from "./hud-bar-kernel.js";
import { buildFavoritesDrawer } from "./hud-favorites-drawer.js";
import { buildKeyboardDrawer } from "./hud-keyboard-drawer.js";
import { buildSignalBadge } from "./hud-signal-badge.js";
import { buildYouTubeSearchDrawer } from "./hud-youtube-form.js";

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
  private barSlotEl: HTMLElement | null = null;
  private drawerSlotEl: HTMLElement | null = null;
  private telemetryClusterEl: HTMLElement | null = null;
  private lastBarKey: string | null = null;
  private lastTelemetryKey: string | null = null;
  private lastDrawerKey: string | null = null;
  private lastDrawer: HudDrawerState = "none";
  private keyboardDraft = "";
  private keyboardRevision = 0;
  private youtubeQueryDraft = "";
  private favoriteError: string | null = null;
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
      rerender: () => {
        this.keyboardRevision += 1;
        this.render(this.store.getState());
      },
      addCurrentPage: (state, favorites) => this.handleAddCurrentPage(state, favorites),
    };
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  mount(container: HTMLElement): void {
    this.container = container;
    this.resetDomRefs();
    this.render(this.store.getState());
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  unmount(): void {
    if (this.container !== null) {
      this.container.replaceChildren();
    }
    this.resetDomRefs();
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
      if (this.barSlotEl !== null || this.drawerSlotEl !== null) {
        this.container.replaceChildren();
        this.resetDomRefs();
      }
      this.container.className = "hud-bar is-hidden";
      return;
    }

    const doc = getDoc(this.container);
    if (state.hud.drawer !== "favorites") {
      this.favoriteError = null;
    }

    const nextContainerClass = state.hud.dimmed ? "hud-bar hud-bar--dimmed" : "hud-bar";
    if (this.container.className !== nextContainerClass) {
      this.container.className = nextContainerClass;
    }

    if (this.barSlotEl === null || this.drawerSlotEl === null) {
      this.barSlotEl = el(doc, "div", { className: "hud-bar-slot" });
      this.drawerSlotEl = el(doc, "div", { className: "hud-drawer-slot" });
      this.container.replaceChildren(this.barSlotEl, this.drawerSlotEl);
    }

    const isStandby = state.role === "SECONDARY_STANDBY";
    const isPrimary = isPrimaryAuthorityRole(state.role);
    const settings = state.settings;
    const targetFps = settings?.stream.fps ?? DEFAULT_STREAM_SETTINGS.fps;
    const currentBitrate = settings?.stream.videoBitrate ?? DEFAULT_STREAM_SETTINGS.videoBitrate;
    const targetBufferMs =
      settings?.stream.targetBufferMs ?? DEFAULT_STREAM_SETTINGS.targetBufferMs;

    // 構造要素のみ変化時に再構築し、1 秒周期のテレメトリ更新で入力欄のフォーカスを失わせない。
    const barKey = [
      isStandby ? "1" : "0",
      isPrimary ? "1" : "0",
      settings === null ? "0" : "1",
      String(targetFps),
      String(currentBitrate),
      state.hud.drawer,
      state.hud.isYouTubePage ? "1" : "0",
    ].join("|");

    if (barKey !== this.lastBarKey) {
      const nextBarInner = this.buildBarInner(
        doc,
        state,
        isStandby,
        isPrimary,
        targetFps,
        currentBitrate,
      );
      this.barSlotEl.replaceChildren(nextBarInner);
      this.lastBarKey = barKey;
      this.lastTelemetryKey = null;
    }

    // テレメトリクラスタのみを局所更新し、検索欄やドロワーの DOM を維持する。
    const rttRounded = state.hud.rttMs === null ? "null" : String(Math.round(state.hud.rttMs));
    const fpsRounded = String(Math.round(state.hud.renderedFps));
    const modeLabel = formatHudModeLabel(state.hud);
    const modeMod = hudModeBadgeModifier(state.hud);
    const telemetryKey = [
      state.wsStatus,
      state.hud.signalLevel,
      rttRounded,
      modeLabel,
      modeMod,
      isPrimary ? "1" : "0",
      state.hud.isStaticScreen ? "1" : "0",
      fpsRounded,
      String(targetFps),
      String(targetBufferMs),
    ].join("|");

    if (this.telemetryClusterEl !== null && telemetryKey !== this.lastTelemetryKey) {
      this.updateTelemetryCluster(doc, this.telemetryClusterEl, state, isPrimary, targetFps);
      this.lastTelemetryKey = telemetryKey;
    }

    // ドロワーは開閉・お気に入り変更・送信リセット時のみ再構築し、車載 OSK の点滅を防ぐ。
    const drawerKey = this.computeDrawerKey(state, isStandby);
    const kbJustOpened = state.hud.drawer === "keyboard" && this.lastDrawer !== "keyboard";
    const ytJustOpened =
      state.hud.drawer === "youtube_search" && this.lastDrawer !== "youtube_search";
    this.lastDrawer = state.hud.drawer;

    if (drawerKey !== this.lastDrawerKey) {
      const prevKbInput = this.drawerSlotEl.querySelector('[data-testid="virtual-keyboard-input"]');
      const hadKbFocus = prevKbInput !== null && doc.activeElement === prevKbInput;
      const prevYtInput = this.drawerSlotEl.querySelector('[data-testid="hud-youtube-input"]');
      const hadYtFocus = prevYtInput !== null && doc.activeElement === prevYtInput;

      if (state.hud.drawer === "keyboard") {
        const nextDrawer = buildKeyboardDrawer(this.kernel, doc, isStandby);
        this.drawerSlotEl.replaceChildren(nextDrawer);
        if (kbJustOpened || hadKbFocus) {
          const kbInput = nextDrawer.querySelector(
            '[data-testid="virtual-keyboard-input"]',
          ) as HTMLInputElement | null;
          kbInput?.focus();
        }
      } else if (state.hud.drawer === "youtube_search") {
        const nextDrawer = buildYouTubeSearchDrawer(this.kernel, doc, isStandby);
        this.drawerSlotEl.replaceChildren(nextDrawer);
        if (ytJustOpened || hadYtFocus) {
          const ytInput = nextDrawer.querySelector(
            '[data-testid="hud-youtube-input"]',
          ) as HTMLInputElement | null;
          ytInput?.focus();
        }
      } else if (state.hud.drawer === "favorites") {
        this.drawerSlotEl.replaceChildren(buildFavoritesDrawer(this.kernel, doc, state));
      } else {
        this.drawerSlotEl.replaceChildren();
      }
      this.lastDrawerKey = drawerKey;
    }
  }

  private resetDomRefs(): void {
    this.barSlotEl = null;
    this.drawerSlotEl = null;
    this.telemetryClusterEl = null;
    this.lastBarKey = null;
    this.lastTelemetryKey = null;
    this.lastDrawerKey = null;
  }

  private computeDrawerKey(state: AppState, isStandby: boolean): string {
    if (state.hud.drawer === "none") {
      return "none";
    }
    if (state.hud.drawer === "keyboard") {
      return `keyboard|${isStandby ? "1" : "0"}|${this.keyboardRevision}`;
    }
    if (state.hud.drawer === "youtube_search") {
      return `youtube_search|${isStandby ? "1" : "0"}`;
    }
    const favs = state.settings?.favorites ?? [];
    const favSig = favs.map((f) => `${f.id}:${f.title}:${f.url}:${f.isHome ? 1 : 0}`).join(",");
    return `favorites|${isStandby ? "1" : "0"}|${state.settings === null ? "0" : "1"}|${this.favoriteError ?? ""}|${favSig}`;
  }

  private buildBarInner(
    doc: Document,
    state: AppState,
    isStandby: boolean,
    isPrimary: boolean,
    targetFps: number,
    currentBitrate: number,
  ): HTMLElement {
    const settings = state.settings;
    const barInner = el(doc, "div", {
      className: "hud-bar__inner",
      attrs: { "data-testid": "hud-bar-inner" },
    });

    // 左側テレメトリ・品質操作群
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

    const telemetryCluster = el(doc, "div", { className: "hud-telemetry-cluster" });
    this.updateTelemetryCluster(doc, telemetryCluster, state, isPrimary, targetFps);
    this.telemetryClusterEl = telemetryCluster;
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
          className: "hud-btn hud-pill-btn hud-fps-toggle",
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
          className: "hud-btn hud-pill-btn hud-bitrate-toggle",
          disabled: settings === null,
          attrs: { "data-action": "cycle-bitrate", "data-testid": "hud-bitrate-toggle" },
        },
      ),
    );

    // 右側入力・ナビ・設定操作群（YouTube 検索を左端へ置き、既存ボタンの右寄せ座標を不変に保つ）
    const rightGroup = el(doc, "div", {
      className: "hud-group",
      attrs: { "data-testid": "hud-right" },
    });

    if (state.hud.isYouTubePage) {
      rightGroup.appendChild(
        hudIconBtn(
          doc,
          "YouTube 検索",
          ICONS.search,
          () => {
            this.store.toggleDrawer("youtube_search");
          },
          {
            className:
              state.hud.drawer === "youtube_search"
                ? "hud-btn hud-icon-btn hud-yt-btn is-active"
                : "hud-btn hud-icon-btn hud-yt-btn",
            disabled: isStandby,
            attrs: {
              "data-action": "toggle-youtube-search",
              "data-testid": "hud-youtube-search",
            },
          },
        ),
      );
    }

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
    return barInner;
  }

  private buildModeStatusButton(doc: Document, state: AppState, isPrimary: boolean): HTMLElement {
    const localMaxMs =
      state.settings?.stream.targetBufferMs ?? DEFAULT_STREAM_SETTINGS.targetBufferMs;
    const display = buildHudModeDisplay(state.hud, { localMaxMs });
    const children: HTMLElement[] = [
      el(doc, "span", {
        className: "hud-live-btn__main",
        text: display.primary,
        attrs: { "data-testid": "hud-live-main" },
      }),
    ];

    if (display.secondary.kind === "buffers") {
      children.push(
        el(
          doc,
          "span",
          {
            className: "hud-live-btn__sub",
            attrs: { "data-testid": "hud-live-sub" },
          },
          [
            el(doc, "span", { className: "hud-buf-loc", text: display.secondary.localText }),
            el(doc, "span", { className: "hud-buf-sep", text: "·" }),
            el(doc, "span", { className: "hud-buf-srv", text: display.secondary.serverText }),
          ],
        ),
      );
    } else if (display.secondary.kind === "text") {
      children.push(
        el(doc, "span", {
          className: "hud-live-btn__sub",
          text: display.secondary.text,
          attrs: { "data-testid": "hud-live-sub" },
        }),
      );
    }

    if (display.showGauge) {
      const localFill = el(doc, "span", { className: "hud-live-gauge__local" });
      localFill.style.width = `${Math.round(display.localRatio * 100)}%`;
      const serverFill = el(doc, "span", { className: "hud-live-gauge__server" });
      serverFill.style.width = `${Math.round(display.serverRatio * 100)}%`;
      children.push(
        el(
          doc,
          "span",
          { className: "hud-live-gauge", attrs: { "data-testid": "hud-live-gauge" } },
          [
            el(doc, "span", { className: "hud-live-gauge__track" }, [localFill]),
            el(doc, "span", { className: "hud-live-gauge__track" }, [serverFill]),
          ],
        ),
      );
    }

    const btn = el(
      doc,
      "button",
      {
        className: `hud-btn hud-live-btn ${hudModeBadgeModifier(state.hud)}`,
        attrs: {
          type: "button",
          "aria-label": formatHudModeLabel(state.hud),
          "data-action": "stream-reset",
          "data-testid": "hud-live-btn",
        },
      },
      children,
    );
    if (!isPrimary) {
      btn.disabled = true;
    }
    btn.addEventListener("click", () => {
      void this.store.requestStreamReset();
    });
    return btn;
  }

  private updateTelemetryCluster(
    doc: Document,
    cluster: HTMLElement,
    state: AppState,
    isPrimary: boolean,
    targetFps: number,
  ): void {
    const fpsText = state.hud.isStaticScreen
      ? "静止中"
      : `${Math.round(state.hud.renderedFps)} FPS`;
    const fpsHealthy = state.hud.renderedFps >= targetFps * 0.8;
    cluster.replaceChildren(
      buildSignalBadge(doc, state),
      this.buildModeStatusButton(doc, state, isPrimary),
      el(doc, "span", {
        className: state.hud.isStaticScreen
          ? "hud-badge hud-fps-badge"
          : fpsHealthy
            ? "hud-badge hud-fps-badge fps--ok"
            : "hud-badge hud-fps-badge fps--warn",
        text: fpsText,
        attrs: { "data-testid": "hud-fps-badge" },
      }),
    );
  }

  private async handleAddCurrentPage(
    _state: AppState,
    favorites: readonly FavoriteItem[],
  ): Promise<void> {
    const latest = this.store.getState();
    const url = latest.hud.currentUrl ?? "";
    const title = latest.hud.currentTitle?.trim() || url;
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
