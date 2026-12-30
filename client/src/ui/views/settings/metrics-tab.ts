import {
  assertNever,
  type EncoderHealthStatus,
  type ServerDiagnosticsSnapshot,
  type TelemetryReportingStatus,
} from "@tesroid/shared";
import type { AppState } from "../../../state/index.js";
import { el, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import { type SettingsTabContext, TWO_TAP_WINDOW_MS } from "./context.js";

function formatConnectionStatus(
  transportKind: AppState["transportKind"],
  webrtcIcePath: AppState["webrtcIcePath"],
  server: ServerDiagnosticsSnapshot | undefined,
  fallbackViaRelay: boolean,
): string {
  if (transportKind !== "webrtc") {
    return "WebSocket直結";
  }
  const viaRelay = server?.requestViaRelay ?? fallbackViaRelay;
  switch (webrtcIcePath) {
    case "p2p":
      return viaRelay ? "WebRTCリレー (P2P)" : "WebRTC直結 (P2P)";
    case "turn":
      return viaRelay ? "WebRTCリレー (TURN)" : "WebRTC直結 (TURN)";
    case "unknown":
      return viaRelay ? "WebRTCリレー経由" : "WebRTC直結";
    default:
      return assertNever(webrtcIcePath);
  }
}

function formatEncoderStatus(encoder: EncoderHealthStatus | undefined): string {
  if (encoder === undefined) {
    return "-";
  }
  const backendLabel =
    encoder.backend === "vaapi" ? "VAAPI" : encoder.backend === "nvenc" ? "NVENC" : "CPU";
  if (!encoder.running) {
    return `停止中 (${backendLabel})`;
  }
  const res = `${encoder.encodeResolution.width}×${encoder.encodeResolution.height}`;
  if (encoder.backend === "vaapi" && encoder.vaapiDriver !== null) {
    return `VAAPI (${encoder.vaapiDriver}) ${res}`;
  }
  if (encoder.backend === "software" && encoder.x264Preset !== null) {
    return `CPU (${encoder.x264Preset}) ${res}`;
  }
  return `${backendLabel} ${res}`;
}

function formatServerCpu(server: ServerDiagnosticsSnapshot | undefined): string {
  if (server === undefined) {
    return "-";
  }
  const la = `LA ${server.loadAvg1m.toFixed(2)} / ${server.cpuCores}c`;
  if (server.cpuUsagePercent !== null) {
    return `${server.cpuUsagePercent.toFixed(1)}% (${la})`;
  }
  return la;
}

export interface MetricsTabState {
  generation: number;
  clearLogsArmedUntilMs: number | null;
  resetReportingIdArmedUntilMs: number | null;
  reportingLoaded: boolean;
  reportingBusy: boolean;
  reportingStatus: TelemetryReportingStatus | null;
  reportingPreviewJson: string | null;
}

export function createMetricsTabState(): MetricsTabState {
  return {
    generation: 0,
    clearLogsArmedUntilMs: null,
    resetReportingIdArmedUntilMs: null,
    reportingLoaded: false,
    reportingBusy: false,
    reportingStatus: null,
    reportingPreviewJson: null,
  };
}

export function resetMetricsTabState(tab: MetricsTabState): void {
  tab.generation += 1;
  tab.clearLogsArmedUntilMs = null;
  tab.resetReportingIdArmedUntilMs = null;
  tab.reportingLoaded = false;
  tab.reportingBusy = false;
  tab.reportingStatus = null;
  tab.reportingPreviewJson = null;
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

async function loadReportingStatusIfNeeded(
  ctx: SettingsTabContext,
  tab: MetricsTabState,
): Promise<void> {
  if (tab.reportingLoaded || tab.reportingBusy) {
    return;
  }
  const startedGen = tab.generation;
  tab.reportingLoaded = true;
  tab.reportingBusy = true;
  try {
    const status = await ctx.store.getTelemetryReportingStatus();
    if (tab.generation !== startedGen) {
      return;
    }
    tab.reportingStatus = status;
  } finally {
    if (tab.generation === startedGen) {
      tab.reportingBusy = false;
      ctx.rerender();
    }
  }
}

async function handleToggleReporting(
  ctx: SettingsTabContext,
  tab: MetricsTabState,
  nextEnabled: boolean,
): Promise<void> {
  if (tab.reportingBusy) {
    return;
  }
  const startedGen = tab.generation;
  tab.reportingBusy = true;
  ctx.rerender();
  try {
    const updated = await ctx.store.setTelemetryReportingEnabled(nextEnabled);
    if (tab.generation !== startedGen) {
      return;
    }
    if (updated !== null) {
      tab.reportingStatus = updated;
    }
  } finally {
    if (tab.generation === startedGen) {
      tab.reportingBusy = false;
      ctx.rerender();
    }
  }
}

async function handlePreviewReporting(
  ctx: SettingsTabContext,
  tab: MetricsTabState,
): Promise<void> {
  if (tab.reportingPreviewJson !== null) {
    tab.reportingPreviewJson = null;
    ctx.rerender();
    return;
  }
  if (tab.reportingBusy) {
    return;
  }
  const startedGen = tab.generation;
  tab.reportingBusy = true;
  ctx.rerender();
  try {
    const preview = await ctx.store.getTelemetryReportingPreview();
    if (tab.generation !== startedGen) {
      return;
    }
    if (preview !== null) {
      tab.reportingPreviewJson = JSON.stringify(preview, null, 2);
    }
  } finally {
    if (tab.generation === startedGen) {
      tab.reportingBusy = false;
      ctx.rerender();
    }
  }
}

async function handleResetReportingIdTap(
  ctx: SettingsTabContext,
  tab: MetricsTabState,
): Promise<void> {
  if (tab.reportingBusy) {
    return;
  }
  const nowMs = ctx.clock.nowMs();
  if (tab.resetReportingIdArmedUntilMs !== null && nowMs <= tab.resetReportingIdArmedUntilMs) {
    const startedGen = tab.generation;
    tab.resetReportingIdArmedUntilMs = null;
    tab.reportingBusy = true;
    ctx.rerender();
    try {
      const updated = await ctx.store.resetTelemetryReportingId();
      if (tab.generation !== startedGen) {
        return;
      }
      if (updated !== null) {
        tab.reportingStatus = updated;
      }
    } finally {
      if (tab.generation === startedGen) {
        tab.reportingBusy = false;
        ctx.rerender();
      }
    }
    return;
  }
  tab.resetReportingIdArmedUntilMs = nowMs + TWO_TAP_WINDOW_MS;
  ctx.rerender();
}

function formatReportingNote(status: TelemetryReportingStatus | null): string {
  if (status === null) {
    return "既定 OFF（オプトイン）。OS / GPU / 配信品質サマリーと正規化エラーのみ送信し、閲覧 URL・IP・PIN は一切送信しません。";
  }
  if (status.forcedOff) {
    if (status.forcedOffReason === "do_not_track") {
      return "環境変数 DO_NOT_TRACK=1 により匿名テレメトリ送信は強制停止されています。";
    }
    if (status.forcedOffReason === "env_disabled") {
      return "環境変数 TELEMETRY_REPORTING_ENABLED=false により匿名テレメトリ送信は無効化されています。";
    }
    return "環境変数 TELEMETRY_ENDPOINT_URL が空または非 HTTPS のため匿名テレメトリ送信は無効化されています。";
  }
  if (status.revoked) {
    return "コレクタ側により匿名 ID が失効されたため自動送信を停止しています。再開するには匿名 ID をリセットしてください。";
  }
  const idText = status.instanceId
    ? `匿名 ID: ${status.instanceId.slice(0, 8)}…`
    : "未登録（有効化後に自動発行）";
  return `${idText} / 本日送信 ${status.dailySentCount}/${status.dailyLimit} 件（閲覧 URL・IP・PIN は一切送信しません）`;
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
  const statusCards: readonly [string, string, string][] = [
    [
      "接続状況",
      formatConnectionStatus(
        state.transportKind,
        state.webrtcIcePath,
        summary?.server,
        state.systemStatus?.requestViaRelay === true,
      ),
      "metric-value metric-value--blue",
    ],
    [
      "エンコーダ",
      formatEncoderStatus(state.health?.encoder),
      state.health?.encoder.running ? "metric-value metric-value--green" : "metric-value",
    ],
    ["サーバー CPU", formatServerCpu(summary?.server), "metric-value"],
  ];
  const metricCards: readonly [string, string, string][] =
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
  for (const [label, value, valueClass] of [...statusCards, ...metricCards]) {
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

  void loadReportingStatusIfNeeded(ctx, tab);
  const repStatus = tab.reportingStatus;
  const repEnabled = repStatus?.enabled ?? false;
  const repForcedOff = repStatus?.forcedOff ?? false;
  const isResetIdArmed =
    tab.resetReportingIdArmedUntilMs !== null && nowMs <= tab.resetReportingIdArmedUntilMs;

  const reportingSectionChildren: HTMLElement[] = [
    el(doc, "div", { className: "settings-section__head" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.activity),
        el(doc, "span", { text: "匿名テレメトリ自動送信（オプトイン）" }),
      ]),
      el(doc, "div", { className: "settings-head-actions" }, [
        touchButton(
          doc,
          repForcedOff ? "環境変数で停止" : repEnabled ? "匿名送信: ON" : "匿名送信: OFF",
          () => {
            void handleToggleReporting(ctx, tab, !repEnabled);
          },
          {
            className:
              repEnabled && !repForcedOff
                ? "btn btn--primary btn--sm"
                : "btn btn--secondary btn--sm",
            disabled: repStatus === null || repForcedOff || tab.reportingBusy || ctx.isReadOnly,
            attrs: { "data-action": "settings-toggle-telemetry-reporting" },
          },
        ),
        touchButton(
          doc,
          tab.reportingPreviewJson !== null ? "プレビューを閉じる" : "送信内容プレビュー",
          () => {
            void handlePreviewReporting(ctx, tab);
          },
          {
            className: "btn btn--secondary btn--sm",
            disabled: tab.reportingBusy,
            attrs: { "data-action": "settings-preview-telemetry-reporting" },
          },
        ),
        touchButton(
          doc,
          isResetIdArmed ? "もう一度タップして確定" : "匿名 ID リセット",
          () => {
            void handleResetReportingIdTap(ctx, tab);
          },
          {
            className: isResetIdArmed ? "btn btn--danger btn--sm" : "btn btn--warn btn--sm",
            disabled: tab.reportingBusy || ctx.isReadOnly,
            attrs: { "data-action": "settings-reset-telemetry-id" },
          },
        ),
      ]),
    ]),
    el(doc, "p", {
      className: "settings-hint",
      text: formatReportingNote(repStatus),
      attrs: { "data-testid": "telemetry-reporting-note" },
    }),
  ];

  if (tab.reportingPreviewJson !== null) {
    reportingSectionChildren.push(
      el(doc, "pre", {
        className: "settings-code-preview",
        text: tab.reportingPreviewJson,
        attrs: { "data-testid": "telemetry-reporting-preview" },
      }),
    );
  }

  root.appendChild(
    el(
      doc,
      "div",
      {
        className: "settings-section settings-section--compact",
        attrs: { "data-testid": "settings-telemetry-reporting" },
      },
      reportingSectionChildren,
    ),
  );

  return root;
}
