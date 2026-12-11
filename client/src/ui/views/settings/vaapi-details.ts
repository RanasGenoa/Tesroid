import { el, touchButton } from "../../dom.js";
import { pickerControl } from "../../touch-picker.js";
import type { GeneralTabContext } from "./context.js";
import type { GeneralDraft } from "./draft.js";

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-09) — VAAPI 稼働時の custom 詳細編集はアプリ内ピッカー/トグルで即時保存する。
export function renderVaapiDetails(
  doc: Document,
  draft: GeneralDraft,
  ctx: GeneralTabContext,
): HTMLElement {
  const details = el(doc, "div", {
    className: "settings-vaapi-block",
    attrs: { "data-testid": "settings-vaapi-details" },
  });
  details.appendChild(
    el(doc, "label", { className: "form-label", text: "VAAPI 詳細（custom プリセット時）" }),
  );

  const compressionControl = pickerControl(
    doc,
    "settings-vaapi-compression",
    `圧縮: ${draft.vaapiCompressionLevel}`,
    () => {
      void ctx
        .openOptionPicker(
          doc,
          "settings-vaapi-compression",
          "VAAPI 圧縮優先度 (1=高速〜7=高圧縮)",
          [1, 2, 3, 4, 5, 6, 7].map((level) => ({ label: String(level), value: level })),
          draft.vaapiCompressionLevel,
        )
        .then((value) => {
          if (value === null) {
            return;
          }
          draft.vaapiCompressionLevel = value;
          void ctx.savePatch({ stream: { vaapi: { compressionLevel: value } } });
        });
    },
    { disabled: ctx.isReadOnly },
  );

  const colorToggle = touchButton(
    doc,
    `GPU色変換: ${draft.vaapiGpuColorConvert ? "ON" : "OFF"}`,
    () => {
      const next = !draft.vaapiGpuColorConvert;
      draft.vaapiGpuColorConvert = next;
      void ctx.savePatch({ stream: { vaapi: { gpuColorConvert: next } } });
    },
    {
      className: draft.vaapiGpuColorConvert ? "btn btn--primary btn--sm" : "btn btn--sm",
      disabled: ctx.isReadOnly,
      attrs: { "data-action": "settings-toggle-vaapi-color" },
    },
  );

  const lowPowerToggle = touchButton(
    doc,
    `VDEnc低電力: ${draft.vaapiLowPower ? "ON" : "OFF"}`,
    () => {
      const next = !draft.vaapiLowPower;
      draft.vaapiLowPower = next;
      void ctx.savePatch({ stream: { vaapi: { lowPower: next } } });
    },
    {
      className: draft.vaapiLowPower ? "btn btn--primary btn--sm" : "btn btn--sm",
      disabled: ctx.isReadOnly,
      attrs: { "data-action": "settings-toggle-vaapi-lowpower" },
    },
  );

  details.appendChild(
    el(doc, "div", { className: "settings-vaapi-row" }, [
      compressionControl,
      colorToggle,
      lowPowerToggle,
    ]),
  );
  return details;
}
