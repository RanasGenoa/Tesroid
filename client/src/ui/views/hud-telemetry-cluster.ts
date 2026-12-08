import { DEFAULT_STREAM_SETTINGS } from "@tesroid/shared";
import {
  type AppState,
  type AppStore,
  buildHudModeDisplay,
  formatHudModeLabel,
  hudModeBadgeModifier,
} from "../../state/index.js";
import { el } from "../dom.js";
import { createSignalBadge, type SignalBadgeHandle } from "./hud-signal-badge.js";

export interface TelemetryClusterHandle {
  readonly element: HTMLElement;
  update(state: AppState, isPrimary: boolean, targetFps: number): void;
}

interface ModeButtonRefs {
  readonly button: HTMLButtonElement;
  readonly mainEl: HTMLElement;
  subEl: HTMLElement | null;
  subKind: "none" | "text" | "buffers";
  locEl: HTMLElement | null;
  srvEl: HTMLElement | null;
  gaugeEl: HTMLElement | null;
  localFillEl: HTMLElement | null;
  serverFillEl: HTMLElement | null;
}

function createModeButtonRefs(
  doc: Document,
  store: AppStore,
  state: AppState,
  isPrimary: boolean,
): ModeButtonRefs {
  const mainEl = el(doc, "span", {
    className: "hud-live-btn__main",
    attrs: { "data-testid": "hud-live-main" },
  });
  const button = el(
    doc,
    "button",
    {
      className: "hud-btn hud-live-btn",
      attrs: {
        type: "button",
        "data-action": "stream-reset",
        "data-testid": "hud-live-btn",
      },
    },
    [mainEl],
  );
  button.addEventListener("click", () => {
    void store.requestStreamReset();
  });

  const refs: ModeButtonRefs = {
    button,
    mainEl,
    subEl: null,
    subKind: "none",
    locEl: null,
    srvEl: null,
    gaugeEl: null,
    localFillEl: null,
    serverFillEl: null,
  };
  patchModeButton(doc, refs, state, isPrimary);
  return refs;
}

function patchModeButton(
  doc: Document,
  refs: ModeButtonRefs,
  state: AppState,
  isPrimary: boolean,
): void {
  const localMaxMs =
    state.settings?.stream.targetBufferMs ?? DEFAULT_STREAM_SETTINGS.targetBufferMs;
  const display = buildHudModeDisplay(state.hud, { localMaxMs });

  const nextClass = `hud-btn hud-live-btn ${hudModeBadgeModifier(state.hud)}`;
  if (refs.button.className !== nextClass) {
    refs.button.className = nextClass;
  }
  const nextAria = formatHudModeLabel(state.hud);
  if (refs.button.getAttribute("aria-label") !== nextAria) {
    refs.button.setAttribute("aria-label", nextAria);
  }
  const nextDisabled = !isPrimary;
  if (refs.button.disabled !== nextDisabled) {
    refs.button.disabled = nextDisabled;
  }
  if (refs.mainEl.textContent !== display.primary) {
    refs.mainEl.textContent = display.primary;
  }

  // Secondary display (none | text | buffers)
  if (display.secondary.kind === "none") {
    if (refs.subEl !== null) {
      refs.subEl.remove();
      refs.subEl = null;
      refs.locEl = null;
      refs.srvEl = null;
      refs.subKind = "none";
    }
  } else if (display.secondary.kind === "text") {
    if (refs.subKind !== "text" || refs.subEl === null) {
      refs.subEl?.remove();
      refs.subEl = el(doc, "span", {
        className: "hud-live-btn__sub",
        text: display.secondary.text,
        attrs: { "data-testid": "hud-live-sub" },
      });
      refs.locEl = null;
      refs.srvEl = null;
      refs.subKind = "text";
      if (refs.gaugeEl !== null) {
        refs.gaugeEl.remove();
        refs.button.appendChild(refs.subEl);
        refs.button.appendChild(refs.gaugeEl);
      } else {
        refs.button.appendChild(refs.subEl);
      }
    } else if (refs.subEl.textContent !== display.secondary.text) {
      refs.subEl.textContent = display.secondary.text;
    }
  } else {
    if (
      refs.subKind !== "buffers" ||
      refs.subEl === null ||
      refs.locEl === null ||
      refs.srvEl === null
    ) {
      refs.subEl?.remove();
      const locEl = el(doc, "span", {
        className: "hud-buf-loc",
        text: display.secondary.localText,
      });
      const sepEl = el(doc, "span", { className: "hud-buf-sep", text: "·" });
      const srvEl = el(doc, "span", {
        className: "hud-buf-srv",
        text: display.secondary.serverText,
      });
      refs.subEl = el(
        doc,
        "span",
        {
          className: "hud-live-btn__sub",
          attrs: { "data-testid": "hud-live-sub" },
        },
        [locEl, sepEl, srvEl],
      );
      refs.locEl = locEl;
      refs.srvEl = srvEl;
      refs.subKind = "buffers";
      if (refs.gaugeEl !== null) {
        refs.gaugeEl.remove();
        refs.button.appendChild(refs.subEl);
        refs.button.appendChild(refs.gaugeEl);
      } else {
        refs.button.appendChild(refs.subEl);
      }
    } else {
      if (refs.locEl.textContent !== display.secondary.localText) {
        refs.locEl.textContent = display.secondary.localText;
      }
      if (refs.srvEl.textContent !== display.secondary.serverText) {
        refs.srvEl.textContent = display.secondary.serverText;
      }
    }
  }

  // Buffer gauge
  if (!display.showGauge) {
    if (refs.gaugeEl !== null) {
      refs.gaugeEl.remove();
      refs.gaugeEl = null;
      refs.localFillEl = null;
      refs.serverFillEl = null;
    }
  } else {
    if (refs.gaugeEl === null || refs.localFillEl === null || refs.serverFillEl === null) {
      const localFillEl = el(doc, "span", { className: "hud-live-gauge__local" });
      const serverFillEl = el(doc, "span", { className: "hud-live-gauge__server" });
      refs.gaugeEl = el(
        doc,
        "span",
        { className: "hud-live-gauge", attrs: { "data-testid": "hud-live-gauge" } },
        [
          el(doc, "span", { className: "hud-live-gauge__track" }, [localFillEl]),
          el(doc, "span", { className: "hud-live-gauge__track" }, [serverFillEl]),
        ],
      );
      refs.localFillEl = localFillEl;
      refs.serverFillEl = serverFillEl;
      refs.button.appendChild(refs.gaugeEl);
    }
    const nextLocalWidth = `${Math.round(display.localRatio * 100)}%`;
    if (refs.localFillEl.style.width !== nextLocalWidth) {
      refs.localFillEl.style.width = nextLocalWidth;
    }
    const nextServerWidth = `${Math.round(display.serverRatio * 100)}%`;
    if (refs.serverFillEl.style.width !== nextServerWidth) {
      refs.serverFillEl.style.width = nextServerWidth;
    }
  }
}

export function createTelemetryCluster(
  doc: Document,
  store: AppStore,
  state: AppState,
  isPrimary: boolean,
  targetFps: number,
): TelemetryClusterHandle {
  const signalBadge: SignalBadgeHandle = createSignalBadge(doc, state, targetFps);
  const modeRefs = createModeButtonRefs(doc, store, state, isPrimary);
  const element = el(doc, "div", { className: "hud-telemetry-cluster" }, [
    signalBadge.element,
    modeRefs.button,
  ]);

  return {
    element,
    update(nextState: AppState, nextIsPrimary: boolean, nextTargetFps: number): void {
      signalBadge.update(nextState, nextTargetFps);
      patchModeButton(doc, modeRefs, nextState, nextIsPrimary);
    },
  };
}
