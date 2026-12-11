import {
  CLIENT_PROFILE_NAMES,
  type ClientProfileName,
  CPU_PERFORMANCE_PRESETS,
  type EncoderBackend,
  GPU_PERFORMANCE_PRESETS,
  isPresetCompatibleWithBackend,
  resolveClientProfile,
  type VideoPerformancePreset,
} from "@tesroid/shared";
import type { AppState } from "../../../state/index.js";
import { el } from "../../dom.js";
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

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-09, AC-12, AC-16)
export function renderPerformanceSection(
  doc: Document,
  state: AppState,
  draft: GeneralDraft,
  ctx: GeneralTabContext,
): HTMLElement {
  const health = state.health;
  const backend: EncoderBackend = health?.encoder.backend ?? "vaapi";
  const backendLabel = health === null ? "取得中..." : health.encoder.backend.toUpperCase();
  const resInfo =
    health !== null
      ? `${health.encoder.captureResolution.width}×${health.encoder.captureResolution.height} → ${health.encoder.encodeResolution.width}×${health.encoder.encodeResolution.height}`
      : "解像度取得中";

  const availablePresets: readonly VideoPerformancePreset[] =
    backend === "software" ? CPU_PERFORMANCE_PRESETS : GPU_PERFORMANCE_PRESETS;
  const effectivePreset: VideoPerformancePreset = isPresetCompatibleWithBackend(
    draft.preset,
    backend,
  )
    ? draft.preset
    : "custom";
  const isCustomPreset = effectivePreset === "custom";

  const presetControl = pickerControl(
    doc,
    "settings-video-preset",
    PRESET_LABELS[effectivePreset],
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-video-preset",
          "サーバー映像プリセット",
          availablePresets.map((p) => ({ label: PRESET_LABELS[p], value: p })),
          effectivePreset,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.preset = value;
          void ctx.savePatch({ stream: { preset: value } });
        });
    },
    { disabled: ctx.isReadOnly },
  );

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
    { disabled: ctx.isReadOnly },
  );

  const children: HTMLElement[] = [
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
    children.push(
      el(doc, "div", {
        className: "warn-banner",
        text: "ソフトウェアエンコード (libx264) 稼働中。CPU 負荷を抑えるため軽量プリセットを推奨します。",
        attrs: { "data-testid": "settings-software-warning" },
      }),
    );
  }

  children.push(
    el(doc, "div", { className: "settings-grid-2" }, [
      el(doc, "div", { className: "form-field form-field--compact" }, [
        el(doc, "label", { text: "サーバー映像プリセット" }),
        presetControl,
      ]),
      el(doc, "div", { className: "form-field form-field--compact" }, [
        el(doc, "label", { text: "クライアント負荷プロファイル" }),
        profileControl,
      ]),
    ]),
  );

  // サーバー映像の詳細設定（最大辺長・VAAPI 詳細）はカスタム選択時のみ表示する。
  if (isCustomPreset) {
    const maxSizeInput = el(doc, "input", {
      className: "form-input form-input--compact",
      attrs: { type: "number", min: "640", max: "1920", "data-testid": "settings-max-size" },
    });
    maxSizeInput.value = String(draft.maxSize);
    maxSizeInput.disabled = ctx.isReadOnly;
    maxSizeInput.addEventListener("input", () => {
      const parsed = Number(maxSizeInput.value);
      if (Number.isFinite(parsed)) {
        draft.maxSize = parsed;
      }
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

    children.push(
      el(doc, "div", { className: "form-field form-field--compact" }, [
        el(doc, "label", { text: "最大エンコード辺長 (640〜1920px)" }),
        maxSizeInput,
      ]),
    );

    if (backend !== "vaapi") {
      children.push(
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
      children.push(renderVaapiDetails(doc, draft, ctx));
    }
  }

  const resolvedProfile = resolveClientProfile({
    active: draft.clientProfileActive,
    custom: {
      scale: draft.customScale,
      allowedFps: parseAllowedFpsText(draft.customAllowedFpsText),
    },
  });
  const previewText = `負荷プレビュー: 実効倍率 ${resolvedProfile.scale.toFixed(2)} / 許容 FPS [${resolvedProfile.allowedFps.join(", ")}]${
    resolvedProfile.defaultBitrateBps !== null
      ? ` / 基準 ${Math.round(resolvedProfile.defaultBitrateBps / 1_000)} kbps`
      : ""
  }`;
  children.push(
    el(doc, "span", {
      className: "form-hint",
      text: previewText,
      attrs: { "data-testid": "settings-profile-preview" },
    }),
  );

  if (draft.clientProfileActive === "custom") {
    const saveCustomProfile = () => {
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
    };

    const customScaleInput = el(doc, "input", {
      className: "form-input form-input--compact",
      attrs: { type: "number", step: "0.05", "data-testid": "settings-custom-scale" },
    });
    customScaleInput.value = String(draft.customScale);
    customScaleInput.disabled = ctx.isReadOnly;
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
      saveCustomProfile();
    });

    const customFpsInput = el(doc, "input", {
      className: "form-input form-input--compact",
      attrs: { type: "text", placeholder: "24,30,60", "data-testid": "settings-custom-fps" },
    });
    customFpsInput.value = draft.customAllowedFpsText;
    customFpsInput.disabled = ctx.isReadOnly;
    customFpsInput.addEventListener("input", () => {
      draft.customAllowedFpsText = customFpsInput.value;
    });
    customFpsInput.addEventListener("change", () => {
      draft.customAllowedFpsText = customFpsInput.value;
      saveCustomProfile();
    });

    children.push(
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

  return el(doc, "div", { className: "settings-section settings-section--compact" }, children);
}
