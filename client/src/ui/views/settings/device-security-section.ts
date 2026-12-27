import type { AdminInviteResponse, DeviceGateStatusResponse } from "@tesroid/shared";
import { el, touchButton } from "../../dom.js";
import { ICONS, svgSpan } from "../../icons.js";
import type { GeneralTabContext } from "./context.js";

export interface DeviceSecurityState {
  status: DeviceGateStatusResponse | null;
  loaded: boolean;
  loading: boolean;
  invite: AdminInviteResponse | null;
  error: string | null;
}

export function createDeviceSecurityState(): DeviceSecurityState {
  return {
    status: null,
    loaded: false,
    loading: false,
    invite: null,
    error: null,
  };
}

export function resetDeviceSecurityState(sec: DeviceSecurityState): void {
  sec.status = null;
  sec.loaded = false;
  sec.loading = false;
  sec.invite = null;
  sec.error = null;
}

function buildSafeQrElement(doc: Document, svgMarkup: string): HTMLElement {
  const wrap = el(doc, "div", {
    className: "qr-svg-wrap",
    attrs: { "data-testid": "admin-invite-qr-svg" },
  });
  const Parser = globalThis.DOMParser;
  if (typeof Parser === "function") {
    const parsed = new Parser().parseFromString(svgMarkup, "image/svg+xml");
    const svg = parsed.documentElement;
    if (svg && svg.nodeName.toLowerCase() === "svg") {
      wrap.appendChild(doc.importNode(svg, true));
      return wrap;
    }
  }
  wrap.textContent = "QR";
  return wrap;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 / AC-24 (既定 OFF・オンデマンド QR 招待)
export function renderDeviceSecuritySection(
  doc: Document,
  ctx: GeneralTabContext,
  sec: DeviceSecurityState,
): HTMLElement {
  if (!sec.loaded && !sec.loading) {
    sec.loading = true;
    void ctx.store.getDeviceGateStatus().then((res) => {
      sec.loading = false;
      sec.loaded = true;
      if (res.ok) {
        sec.status = res.data;
        sec.error = null;
      } else {
        sec.error = res.error;
      }
      ctx.rerender();
    });
  }

  const gateEnabled = sec.status?.enabled === true;
  const adminCount = sec.status?.adminCount ?? 0;
  const carCount = sec.status?.carCount ?? 0;
  const canToggle = !ctx.isReadOnly && (gateEnabled || adminCount > 0);

  const children: HTMLElement[] = [
    el(doc, "div", { className: "settings-section__head" }, [
      el(doc, "div", { className: "settings-section__title" }, [
        svgSpan(doc, ICONS.lock),
        el(doc, "span", { text: "端末承認ゲート（オプション）" }),
      ]),
      el(doc, "span", {
        className: "settings-auto-badge",
        text: gateEnabled ? "ON（有効）" : "OFF（既定）",
        attrs: { "data-testid": "device-gate-badge" },
      }),
    ]),
    el(doc, "p", {
      className: "form-hint",
      text: `管理用スマホ: ${adminCount} 台 / 承認済み車載端末: ${carCount} 台。有効化するには先に管理用スマホを 1 台以上登録してください。`,
    }),
  ];

  if (sec.error !== null) {
    children.push(
      el(doc, "div", {
        className: "error-banner",
        text: sec.error,
        attrs: { "data-testid": "device-gate-error" },
      }),
    );
  }

  children.push(
    el(doc, "div", { className: "row-actions" }, [
      touchButton(
        doc,
        gateEnabled ? "承認ゲートを OFF" : "承認ゲートを ON",
        () => {
          sec.error = null;
          void ctx.store.setDeviceGateEnabled(!gateEnabled).then((res) => {
            if (res.ok) {
              sec.status = res.data;
            } else {
              sec.error = res.error;
            }
            ctx.rerender();
          });
        },
        {
          className: gateEnabled ? "btn btn--secondary btn--sm" : "btn btn--primary btn--sm",
          disabled: !canToggle,
          attrs: { "data-action": "device-gate-toggle" },
        },
      ),
      touchButton(
        doc,
        "管理用スマホを招待",
        () => {
          sec.error = null;
          void ctx.store.createAdminInvite().then((res) => {
            if (res.ok) {
              sec.invite = res.data;
            } else {
              sec.error = res.error;
            }
            ctx.rerender();
          });
        },
        {
          className: "btn btn--secondary btn--sm",
          disabled: ctx.isReadOnly,
          attrs: { "data-action": "admin-invite-create" },
        },
      ),
    ]),
  );

  // QR コードは明示操作で招待発行したときだけ描画する（既定非表示）。
  if (sec.invite !== null) {
    const invite = sec.invite;
    const modal = el(
      doc,
      "div",
      {
        className: "qr-modal-box",
        attrs: { "data-testid": "admin-invite-qr-modal" },
      },
      [
        el(doc, "p", {
          className: "form-hint",
          text: "10 分間・1 回限り有効。管理用スマホのカメラで読み取って登録してください。",
        }),
        buildSafeQrElement(doc, invite.qrSvg),
        el(doc, "div", {
          className: "qr-invite-url",
          text: invite.inviteUrl,
          attrs: { "data-testid": "admin-invite-url" },
        }),
        el(doc, "div", { className: "row-actions" }, [
          touchButton(
            doc,
            "閉じる",
            () => {
              sec.invite = null;
              ctx.rerender();
            },
            {
              className: "btn btn--secondary btn--sm",
              attrs: { "data-action": "admin-invite-close" },
            },
          ),
        ]),
      ],
    );
    children.push(modal);
  }

  return el(
    doc,
    "div",
    {
      className: "settings-section settings-section--compact",
      attrs: { "data-testid": "settings-device-security" },
    },
    children,
  );
}
