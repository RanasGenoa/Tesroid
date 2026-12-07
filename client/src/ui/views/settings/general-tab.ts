import {
  AUDIO_BITRATE_OPTIONS,
  CLIENT_PROFILE_NAMES,
  type ClientProfileName,
  CPU_PERFORMANCE_PRESETS,
  DISPLAY_SCALE_UI_OPTIONS,
  type EncoderBackend,
  GPU_PERFORMANCE_PRESETS,
  isPresetCompatibleWithBackend,
  resolveClientProfile,
  TARGET_BUFFER_MS_OPTIONS,
  type VideoPerformancePreset,
} from "@tesroid/shared";
import type { AppState } from "../../../state/index.js";
import { el, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import { pickerControl } from "../../touch-picker.js";
import type { GeneralTabContext } from "./context.js";
import { type GeneralDraft, parseAllowedFpsText } from "./draft.js";
import { renderVaapiDetails } from "./vaapi-details.js";

const PRESET_LABELS: Readonly<Record<VideoPerformancePreset, string>> = {
  high: "高画質 GPU (max 1920)",
  balanced: "標準 GPU (max 1280)",
  low_power: "省電力 GPU (max 960)",
  cpu_balanced: "標準 CPU (max 1280)",
  cpu_low_power: "省電力 CPU (max 960)",
  custom: "カスタム (custom)",
};

const PROFILE_LABELS: Readonly<Record<ClientProfileName, string>> = {
  standard: "標準（Ryzen/MCU3 推奨）",
  lightweight: "軽量（Intel/MCU2・65% / 30fps上限）",
  custom: "カスタム（詳細設定）",
};

function displayScaleLabel(scale: number): string {
  return scale === 100 ? "100% (既定)" : `${scale}%`;
}

const TARGET_BUFFER_GUIDANCE: Readonly<Record<number, string>> = {
  0: "オフ 0.1秒（超低遅延優先）",
  2000: "軽量 2秒（Intel/MCU2 向け・約 280KB）",
  5000: "標準 5秒（市街地向け・約 700KB）",
  10000: "推奨 10秒（既定・トンネル/郊外・Ryzen 推奨）",
  20000: "拡張 20秒（山間部/長大トンネル・約 13MB）",
  30000: "最大 30秒（弱電波・極限耐障害・約 19MB）",
};

function targetBufferLabel(ms: number): string {
  return TARGET_BUFFER_GUIDANCE[ms] ?? `${ms.toLocaleString("en-US")} ms`;
}

function audioBitrateLabel(bps: number): string {
  const kbps = Math.round(bps / 1_000);
  return bps === 128_000 ? `${kbps} kbps (既定)` : `${kbps} kbps`;
}

export interface GeneralTabState {
  error: string | null;
  statusMessage: string | null;
}

export function createGeneralTabState(): GeneralTabState {
  return { error: null, statusMessage: null };
}

export function resetGeneralTabState(tab: GeneralTabState): void {
  tab.error = null;
  tab.statusMessage = null;
}

export function renderGeneralTab(
  doc: Document,
  state: AppState,
  draft: GeneralDraft | null,
  ctx: GeneralTabContext,
  tab: GeneralTabState,
  onChangePin: (draft: GeneralDraft) => Promise<void>,
): HTMLElement {
  const root = el(doc, "div", {
    className: "settings-stack",
    attrs: { "data-testid": "settings-tab-general" },
  });

  if (draft === null) {
    root.appendChild(el(doc, "p", { text: "設定を読み込み中..." }));
    return root;
  }
  const health = state.health;
  const backend: EncoderBackend = health?.encoder.backend ?? "vaapi";

  const err = tab.error ?? state.errorBanner;
  if (err !== null) {
    root.appendChild(
      el(doc, "div", {
        className: "error-banner",
        text: err,
        attrs: { "data-testid": "settings-general-error" },
      }),
    );
  }
  if (tab.statusMessage !== null) {
    root.appendChild(
      el(doc, "div", {
        className: "success-banner",
        text: tab.statusMessage,
        attrs: { "data-testid": "settings-general-status" },
      }),
    );
  }

  // 1. 表示・バッファ・音声（最頻出セクションを最上部へ配置し、選択と同時に即時保存）
  const scaleControl = pickerControl(
    doc,
    "settings-display-scale",
    displayScaleLabel(draft.displayScale),
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-display-scale",
          "ブラウザ表示拡大率",
          DISPLAY_SCALE_UI_OPTIONS.map((scale) => ({
            label: displayScaleLabel(scale),
            value: scale,
          })),
          draft.displayScale,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.displayScale = value;
          void ctx.savePatch({ stream: { displayScale: value } });
        });
    },
  );

  const audioControl = pickerControl(
    doc,
    "settings-audio-bitrate",
    audioBitrateLabel(draft.audioBitrate),
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-audio-bitrate",
          "音声ビットレート",
          AUDIO_BITRATE_OPTIONS.map((bps) => ({
            label: audioBitrateLabel(bps),
            value: bps,
          })),
          draft.audioBitrate,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.audioBitrate = value;
          void ctx.savePatch({ stream: { audioBitrate: value } });
        });
    },
  );

  const bufferControl = pickerControl(
    doc,
    "settings-target-buffer",
    targetBufferLabel(draft.targetBufferMs),
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-target-buffer",
          "先行バッファ深度",
          TARGET_BUFFER_MS_OPTIONS.map((ms) => ({
            label: targetBufferLabel(ms),
            value: ms,
          })),
          draft.targetBufferMs,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.targetBufferMs = value;
          void ctx.savePatch({ stream: { targetBufferMs: value } });
        });
    },
  );

  root.appendChild(
    el(doc, "div", { className: "settings-section settings-section--compact" }, [
      el(doc, "div", { className: "settings-section__head" }, [
        el(doc, "div", { className: "settings-section__title" }, [
          svgSpan(doc, ICONS.monitor),
          el(doc, "span", { text: "表示・バッファ・音声" }),
        ]),
        el(doc, "span", { className: "settings-auto-badge", text: "変更は即時反映" }),
      ]),
      el(doc, "div", { className: "settings-grid-2" }, [
        el(doc, "div", { className: "form-field form-field--compact" }, [
          el(doc, "label", { text: "ブラウザ表示拡大率" }),
          scaleControl,
        ]),
        el(doc, "div", { className: "form-field form-field--compact" }, [
          el(doc, "label", { text: "音声ビットレート" }),
          audioControl,
        ]),
      ]),
      el(doc, "div", { className: "form-field form-field--compact" }, [
        el(doc, "label", { text: "先行バッファ深度" }),
        bufferControl,
      ]),
    ]),
  );

  // 2. サーバー映像パフォーマンス & クライアント負荷プロファイル
  const backendLabel = health === null ? "取得中..." : health.encoder.backend.toUpperCase();
  const resInfo =
    health !== null
      ? `${health.encoder.captureResolution.width}×${health.encoder.captureResolution.height} → ${health.encoder.encodeResolution.width}×${health.encoder.encodeResolution.height}`
      : "解像度取得中";

  const availablePresets: readonly VideoPerformancePreset[] =
    backend === "software" ? CPU_PERFORMANCE_PRESETS : GPU_PERFORMANCE_PRESETS;
  const currentPresetValue = (): VideoPerformancePreset =>
    isPresetCompatibleWithBackend(draft.preset, backend) ? draft.preset : "custom";
  const presetControl = pickerControl(
    doc,
    "settings-video-preset",
    PRESET_LABELS[currentPresetValue()],
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-video-preset",
          "サーバー映像プリセット",
          availablePresets.map((p) => ({ label: PRESET_LABELS[p], value: p })),
          currentPresetValue(),
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.preset = value;
          void ctx.savePatch({ stream: { preset: value } });
        });
    },
  );

  const maxSizeInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: { type: "number", min: "640", max: "1920", "data-testid": "settings-max-size" },
  });
  maxSizeInput.value = String(draft.maxSize);
  maxSizeInput.addEventListener("input", () => {
    const parsed = Number(maxSizeInput.value);
    if (Number.isFinite(parsed)) {
      draft.maxSize = parsed;
    }
    draft.preset = "custom";
    presetControl.textContent = PRESET_LABELS.custom;
  });
  maxSizeInput.addEventListener("change", () => {
    const parsed = Number(maxSizeInput.value);
    if (!Number.isFinite(parsed)) {
      return;
    }
    draft.maxSize = parsed;
    draft.preset = "custom";
    void ctx.savePatch({ stream: { preset: "custom", maxSize: parsed } });
  });

  const videoSectionChildren: HTMLElement[] = [
    el(doc, "div", { className: "settings-section__head" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.zap),
        el(doc, "span", { text: "映像パフォーマンス & 負荷" }),
      ]),
      el(
        doc,
        "span",
        {
          className: "encoder-status-chip",
          attrs: { "data-testid": "settings-encoder-health" },
        },
        [el(doc, "strong", { text: backendLabel }), el(doc, "span", { text: resInfo })],
      ),
    ]),
  ];

  if (health?.encoder.backend === "software") {
    videoSectionChildren.push(
      el(doc, "div", {
        className: "warn-banner",
        text: "ソフトウェアエンコード (libx264) 稼働中。CPU 負荷を抑えるため軽量プリセットを推奨します。",
        attrs: { "data-testid": "settings-software-warning" },
      }),
    );
  }

  videoSectionChildren.push(
    el(doc, "div", { className: "settings-grid-2" }, [
      el(doc, "div", { className: "form-field form-field--compact" }, [
        el(doc, "label", { text: "サーバー映像プリセット" }),
        presetControl,
      ]),
      el(doc, "div", { className: "form-field form-field--compact" }, [
        el(doc, "label", { text: "最大エンコード辺長 (640〜1920px)" }),
        maxSizeInput,
      ]),
    ]),
  );

  if (backend !== "vaapi") {
    videoSectionChildren.push(
      el(doc, "div", {
        className: "form-hint",
        text:
          backend === "nvenc"
            ? "VAAPI 詳細設定は NVENC バックエンド使用中のため無効化されています。"
            : "VAAPI 詳細設定はソフトウェア (CPU) バックエンド使用中のため無効化されています。",
        attrs: { "data-testid": "settings-vaapi-disabled-reason" },
      }),
    );
  } else {
    videoSectionChildren.push(renderVaapiDetails(doc, draft, ctx));
  }

  const profileControl = pickerControl(
    doc,
    "settings-client-profile",
    PROFILE_LABELS[draft.clientProfileActive],
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-client-profile",
          "クライアント負荷プロファイル",
          CLIENT_PROFILE_NAMES.map((name) => ({ label: PROFILE_LABELS[name], value: name })),
          draft.clientProfileActive,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.clientProfileActive = value;
          void ctx.savePatch({
            stream: { clientProfile: { active: value } },
          });
        });
    },
  );

  const resolvedProfile = resolveClientProfile({
    active: draft.clientProfileActive,
    custom: {
      scale: draft.customScale,
      allowedFps: parseAllowedFpsText(draft.customAllowedFpsText),
    },
  });
  const previewText = `実効倍率: ${resolvedProfile.scale.toFixed(2)} / 許容 FPS: [${resolvedProfile.allowedFps.join(", ")}]${
    resolvedProfile.defaultBitrateBps !== null
      ? ` / 基準: ${Math.round(resolvedProfile.defaultBitrateBps / 1_000)} kbps`
      : ""
  }`;

  videoSectionChildren.push(
    el(doc, "div", { className: "form-field form-field--compact" }, [
      el(doc, "label", { text: "クライアント負荷プロファイル" }),
      profileControl,
      el(doc, "span", {
        className: "form-hint",
        text: previewText,
        attrs: { "data-testid": "settings-profile-preview" },
      }),
    ]),
  );

  if (draft.clientProfileActive === "custom") {
    const customScaleInput = el(doc, "input", {
      className: "form-input form-input--compact",
      attrs: { type: "number", step: "0.05", "data-testid": "settings-custom-scale" },
    });
    customScaleInput.value = String(draft.customScale);
    customScaleInput.addEventListener("input", () => {
      const val = Number(customScaleInput.value);
      if (Number.isFinite(val)) {
        draft.customScale = val;
      }
    });
    customScaleInput.addEventListener("change", () => {
      const val = Number(customScaleInput.value);
      if (!Number.isFinite(val)) {
        return;
      }
      draft.customScale = val;
      void ctx.savePatch({
        stream: {
          clientProfile: {
            active: "custom",
            custom: {
              scale: draft.customScale,
              allowedFps: parseAllowedFpsText(draft.customAllowedFpsText),
            },
          },
        },
      });
    });

    const customFpsInput = el(doc, "input", {
      className: "form-input form-input--compact",
      attrs: { type: "text", placeholder: "24,30,60", "data-testid": "settings-custom-fps" },
    });
    customFpsInput.value = draft.customAllowedFpsText;
    customFpsInput.addEventListener("input", () => {
      draft.customAllowedFpsText = customFpsInput.value;
    });
    customFpsInput.addEventListener("change", () => {
      draft.customAllowedFpsText = customFpsInput.value;
      void ctx.savePatch({
        stream: {
          clientProfile: {
            active: "custom",
            custom: {
              scale: draft.customScale,
              allowedFps: parseAllowedFpsText(draft.customAllowedFpsText),
            },
          },
        },
      });
    });

    videoSectionChildren.push(
      el(doc, "div", { className: "settings-grid-2" }, [
        el(doc, "div", { className: "form-field form-field--compact" }, [
          el(doc, "label", { text: "カスタム倍率 (0.4〜1.0)" }),
          customScaleInput,
        ]),
        el(doc, "div", { className: "form-field form-field--compact" }, [
          el(doc, "label", { text: "許容 FPS (カンマ区切り)" }),
          customFpsInput,
        ]),
      ]),
    );
  }

  root.appendChild(
    el(
      doc,
      "div",
      { className: "settings-section settings-section--compact" },
      videoSectionChildren,
    ),
  );

  // 3. セキュリティ (PIN 変更) — 変更頻度が低いため最下部へ配置し、誤送信防止のため専用ボタンで確定
  const pinInput = el(doc, "input", {
    className: "form-input form-input--compact",
    attrs: {
      type: "password",
      inputmode: "numeric",
      placeholder: "新しい PIN (4〜8 桁半角数字)",
      "data-testid": "settings-pin-input",
    },
  });
  pinInput.value = draft.pin;
  pinInput.addEventListener("input", () => {
    draft.pin = pinInput.value;
  });

  root.appendChild(
    el(doc, "div", { className: "settings-section settings-section--compact" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.lock),
        el(doc, "span", { text: "セキュリティ (PIN 変更)" }),
      ]),
      el(doc, "div", { className: "settings-inline-row" }, [
        pinInput,
        touchButton(
          doc,
          "PIN を変更",
          () => {
            void onChangePin(draft);
          },
          {
            className: "btn btn--secondary btn--sm",
            attrs: { "data-action": "settings-pin-save" },
          },
        ),
      ]),
    ]),
  );

  return root;
}
