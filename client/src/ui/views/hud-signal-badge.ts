import type { AppState, SignalQualityLevel } from "../../state/index.js";
import { el } from "../dom.js";

function signalBarsActiveCount(level: SignalQualityLevel): number {
  switch (level) {
    case "good":
      return 4;
    case "degraded":
      return 2;
    case "stall":
    case "reconnecting":
      return 1;
    case "disconnected":
      return 0;
  }
}

function formatSignalText(state: AppState): string {
  if (state.wsStatus === "DISCONNECTED" || state.wsStatus === "TERMINAL_CLOSED") {
    return "切断";
  }
  if (state.wsStatus === "CONNECTING" || state.hud.rttMs === null) {
    return "接続中";
  }
  return `${Math.round(state.hud.rttMs)}ms`;
}

export function buildSignalBadge(doc: Document, state: AppState): HTMLElement {
  const activeBars = signalBarsActiveCount(state.hud.signalLevel);
  const bars = el(doc, "span", { className: "signal-bars" });
  for (let i = 1; i <= 4; i += 1) {
    bars.appendChild(
      el(doc, "span", {
        className:
          i <= activeBars ? `signal-bar signal-bar--${i} is-active` : `signal-bar signal-bar--${i}`,
      }),
    );
  }

  return el(
    doc,
    "span",
    {
      className: `hud-badge hud-rtt-badge signal--${state.hud.signalLevel}`,
      attrs: { "data-testid": "hud-rtt-badge", "data-signal": state.hud.signalLevel },
    },
    [
      bars,
      el(doc, "span", {
        className: state.hud.signalLevel === "good" ? "status-dot pulse" : "status-dot",
      }),
      el(doc, "span", {
        className: "hud-rtt-text",
        text: formatSignalText(state),
        attrs: { "data-testid": "hud-rtt-text" },
      }),
    ],
  );
}
