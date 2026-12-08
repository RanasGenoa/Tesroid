import { type AppState, type AppStore, formatBitrateLabel } from "../../state/index.js";
import { el, svgIconButton } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";
import { createTelemetryCluster, type TelemetryClusterHandle } from "./hud-telemetry-cluster.js";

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

export interface BuiltHudBar {
  readonly element: HTMLElement;
  readonly telemetryCluster: TelemetryClusterHandle;
}

export function buildHudBarInner(
  doc: Document,
  store: AppStore,
  state: AppState,
  isStandby: boolean,
  isPrimary: boolean,
  targetFps: number,
  currentBitrate: number,
): BuiltHudBar {
  const settings = state.settings;
  const barInner = el(doc, "div", {
    className: "hud-bar__inner",
    attrs: { "data-testid": "hud-bar-inner" },
  });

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
        store.openModal({ kind: "power_control" });
      },
      {
        className: "hud-btn hud-stop-btn",
        attrs: { "data-action": "open-power" },
      },
    ),
  );

  leftGroup.appendChild(el(doc, "span", { className: "hud-divider" }));

  const telemetryCluster = createTelemetryCluster(doc, store, state, isPrimary, targetFps);
  leftGroup.appendChild(telemetryCluster.element);

  leftGroup.appendChild(el(doc, "span", { className: "hud-divider" }));

  leftGroup.appendChild(
    hudPillBtn(
      doc,
      ICONS.zap,
      `${targetFps} FPS`,
      () => {
        void store.cycleFps();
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
        void store.cycleBitrate();
      },
      {
        className: "hud-btn hud-pill-btn hud-bitrate-toggle",
        disabled: settings === null,
        attrs: { "data-action": "cycle-bitrate", "data-testid": "hud-bitrate-toggle" },
      },
    ),
  );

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
          store.toggleDrawer("youtube_search");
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
        store.toggleDrawer("keyboard");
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
        store.navigateBack();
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
        store.navigateHome();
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
        store.toggleDrawer("favorites");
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
        store.openSettingsWithAuthCheck();
      },
      {
        attrs: { "data-action": "open-settings", "data-testid": "hud-settings-btn" },
      },
    ),
  );

  barInner.appendChild(leftGroup);
  barInner.appendChild(rightGroup);
  return { element: barInner, telemetryCluster };
}
