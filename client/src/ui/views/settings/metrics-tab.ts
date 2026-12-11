import type { AppState } from "../../../state/index.js";
import { el, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import { type SettingsTabContext, TWO_TAP_WINDOW_MS } from "./context.js";

export interface MetricsTabState {
  clearLogsArmedUntilMs: number | null;
}

export function createMetricsTabState(): MetricsTabState {
  return { clearLogsArmedUntilMs: null };
}

export function resetMetricsTabState(tab: MetricsTabState): void {
  tab.clearLogsArmedUntilMs = null;
}

async function handleClearTelemetryTap(
  ctx: SettingsTabContext,
  tab: MetricsTabState,
): Promise<void> {
  const nowMs = ctx.clock.nowMs();
  if (tab.clearLogsArmedUntilMs !== null && nowMs <= tab.clearLogsArmedUntilMs) {
    tab.clearLogsArmedUntilMs = null;
    await ctx.store.deleteTelemetryLogs();
    ctx.rerender();
    return;
  }
  tab.clearLogsArmedUntilMs = nowMs + TWO_TAP_WINDOW_MS;
  ctx.rerender();
}

export function renderMetricsTab(
  doc: Document,
  state: AppState,
  ctx: SettingsTabContext,
  tab: MetricsTabState,
): HTMLElement {
  const root = el(doc, "div", {
    className: "settings-stack",
    attrs: { "data-testid": "settings-tab-metrics" },
  });

  const summary = state.metricsSummary;
  const grid = el(doc, "div", { className: "metrics-grid metrics-grid--compact" });
  const cards: readonly [string, string, string][] =
    summary === null
      ? [["ステータス", "集計データを取得中...", "metric-value"]]
      : [
          [
            "現在 / 平均 FPS",
            `${summary.currentFps.toFixed(1)} / ${summary.avgFps.toFixed(1)}`,
            "metric-value metric-value--green",
          ],
          [
            "平均 / 最大 RTT",
            `${summary.avgRttMs.toFixed(1)} / ${summary.maxRttMs.toFixed(1)} ms`,
            "metric-value metric-value--blue",
          ],
          [
            "平均ビットレート",
            `${summary.avgBitrateKbps.toFixed(0)} kbps`,
            "metric-value metric-value--blue",
          ],
          [
            "ドロップフレーム",
            `${summary.totalDroppedFrames}`,
            summary.totalDroppedFrames > 0 ? "metric-value metric-value--red" : "metric-value",
          ],
          [
            "デコーダエラー",
            `${summary.totalDecoderErrors}`,
            summary.totalDecoderErrors > 0 ? "metric-value metric-value--red" : "metric-value",
          ],
          ["平均 A/V ズレ", `${summary.avgAvDriftMs.toFixed(1)} ms`, "metric-value"],
          ["サンプル数", `${summary.sampleCount}`, "metric-value"],
        ];
  for (const [label, value, valueClass] of cards) {
    grid.appendChild(
      el(doc, "div", { className: "metric-card metric-card--compact" }, [
        el(doc, "span", { className: "metric-label", text: label }),
        el(doc, "span", { className: valueClass, text: value }),
      ]),
    );
  }
  root.appendChild(grid);

  const telemetryEnabled = state.settings?.stream.telemetryEnabled ?? false;
  const nowMs = ctx.clock.nowMs();
  const isClearArmed = tab.clearLogsArmedUntilMs !== null && nowMs <= tab.clearLogsArmedUntilMs;

  const clearBtn = el(
    doc,
    "button",
    {
      className: isClearArmed ? "btn btn--danger btn--sm" : "btn btn--warn btn--sm",
      attrs: { type: "button", "data-action": "settings-clear-telemetry" },
    },
    [
      svgSpan(doc, ICONS.trash),
      el(doc, "span", {
        text: isClearArmed ? "もう一度タップして確定" : "サーバーログ全消去",
      }),
    ],
  );
  clearBtn.disabled = ctx.isReadOnly;
  clearBtn.addEventListener("click", () => {
    void handleClearTelemetryTap(ctx, tab);
  });

  root.appendChild(
    el(doc, "div", { className: "settings-section settings-section--compact" }, [
      el(doc, "div", { className: "settings-section__head" }, [
        el(doc, "div", { className: "settings-section__title" }, [
          svgSpan(doc, ICONS.activity),
          el(doc, "span", { text: "詳細テレメトリ & ログ" }),
        ]),
        el(doc, "div", { className: "settings-head-actions" }, [
          touchButton(
            doc,
            telemetryEnabled ? "詳細収集: ON" : "詳細収集: OFF",
            () => {
              void ctx.store.saveSettings({
                stream: { telemetryEnabled: !telemetryEnabled },
              });
            },
            {
              className: telemetryEnabled
                ? "btn btn--primary btn--sm"
                : "btn btn--secondary btn--sm",
              disabled: state.settings === null || ctx.isReadOnly,
              attrs: { "data-action": "settings-toggle-telemetry" },
            },
          ),
          clearBtn,
        ]),
      ]),
    ]),
  );

  return root;
}
