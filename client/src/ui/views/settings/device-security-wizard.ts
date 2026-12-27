import {
  type AdminInviteResponse,
  type DeviceGateStatusResponse,
  isValidPin,
} from "@tesroid/shared";
import { el, touchButton } from "../../dom.js";
import type { GeneralTabContext } from "./context.js";

type InvitePollTimerHandle = ReturnType<GeneralTabContext["clock"]["setTimeout"]>;

export type DeviceAuthUiPhase =
  | { readonly kind: "IDLE" }
  | { readonly kind: "ONBOARD_NOTICE" }
  | { readonly kind: "ONBOARD_WAIT_QR"; readonly invite: AdminInviteResponse }
  | {
      kind: "ONBOARD_CAR_PIN";
      deviceName: string;
      pin: string;
      pinless: boolean;
      submitting: boolean;
    }
  | { readonly kind: "DISABLE_CONFIRM" }
  | { readonly kind: "EXTRA_INVITE_QR"; readonly invite: AdminInviteResponse };

export interface DeviceSecurityState {
  status: DeviceGateStatusResponse | null;
  loaded: boolean;
  loading: boolean;
  phase: DeviceAuthUiPhase;
  pollTimer: InvitePollTimerHandle | null;
  error: string | null;
}

export const DEVICE_AUTH_NOTICES: readonly string[] = [
  "固定ドメインの HTTPS URL が必須です（再起動等で URL が動的に変わる環境では Cookie が引き継がれず使用できません）。",
  "端末識別は Cookie で行います。別ブラウザへの切替・シークレットモード・Cookie 削除・機種変更をすると未承認扱いとなりログインできなくなります。",
  "管理用スマホで開いた /pair/admin/ を必ずブックマーク（またはホーム画面に追加）してください。",
  "万一スマホ紛失や Cookie 消失で入れなくなった場合は、サーバー永続データ内の device-auth.json を削除して再起動すると、設定や Chrome ログインを保持したまま解除できます。",
];

export const INVITE_POLL_INTERVAL_MS = 2_000;

export function buildSafeQrElement(doc: Document, svgMarkup: string): HTMLElement {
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

export function stopInvitePoll(sec: DeviceSecurityState, ctx?: GeneralTabContext): void {
  if (sec.pollTimer !== null) {
    if (ctx !== undefined) {
      ctx.clock.clearTimeout(sec.pollTimer);
    } else {
      sec.pollTimer.cancel();
    }
    sec.pollTimer = null;
  }
}

export function startInvitePoll(
  sec: DeviceSecurityState,
  ctx: GeneralTabContext,
  inviteId: string,
): void {
  stopInvitePoll(sec, ctx);
  const scheduleNext = () => {
    sec.pollTimer = ctx.clock.setTimeout(() => {
      sec.pollTimer = null;
      if (sec.phase.kind !== "ONBOARD_WAIT_QR" || sec.phase.invite.inviteId !== inviteId) {
        return;
      }
      void ctx.store.getAdminInviteStatus(inviteId).then((res) => {
        if (sec.phase.kind !== "ONBOARD_WAIT_QR" || sec.phase.invite.inviteId !== inviteId) {
          return;
        }
        if (!res.ok) {
          scheduleNext();
          return;
        }
        if (res.data.state === "consumed") {
          sec.error = null;
          if (sec.status !== null) {
            sec.status = { ...sec.status, adminCount: Math.max(1, sec.status.adminCount) };
          }
          sec.phase = {
            kind: "ONBOARD_CAR_PIN",
            deviceName: "車載ブラウザ",
            pin: "",
            pinless: false,
            submitting: false,
          };
          ctx.rerender();
          return;
        }
        if (res.data.state === "expired" || res.data.state === "unknown") {
          sec.error = "招待 QR の有効期限が切れました。もう一度発行してください。";
          sec.phase = { kind: "ONBOARD_NOTICE" };
          ctx.rerender();
          return;
        }
        scheduleNext();
      });
    }, INVITE_POLL_INTERVAL_MS);
  };
  scheduleNext();
}

function buildNoticeList(doc: Document): HTMLElement {
  return el(
    doc,
    "ul",
    { className: "device-auth-notices" },
    DEVICE_AUTH_NOTICES.map((text) => el(doc, "li", { text })),
  );
}

function cancelOnboardingAndReset(sec: DeviceSecurityState, ctx: GeneralTabContext): void {
  stopInvitePoll(sec, ctx);
  sec.error = null;
  sec.phase = { kind: "IDLE" };
  ctx.rerender();
  void ctx.store.setDeviceGateEnabled(false).then((res) => {
    if (res.ok) sec.status = res.data;
    else sec.error = res.error;
    ctx.rerender();
  });
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 / AC-26・AC-27・AC-28
export function renderDeviceAuthPhasePanel(
  doc: Document,
  ctx: GeneralTabContext,
  sec: DeviceSecurityState,
): HTMLElement | null {
  const phase = sec.phase;
  switch (phase.kind) {
    case "IDLE":
      return null;

    case "ONBOARD_NOTICE":
      return el(
        doc,
        "div",
        {
          className: "device-auth-panel",
          attrs: { "data-testid": "device-auth-notice-step" },
        },
        [
          el(doc, "p", {
            className: "device-auth-step-title",
            text: "Step 1 / 3: 有効化前の注意事項確認",
          }),
          buildNoticeList(doc),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              "注意事項を確認して次へ",
              () => {
                sec.error = null;
                void (async () => {
                  const hasResidual =
                    (sec.status?.adminCount ?? 0) > 0 || (sec.status?.carCount ?? 0) > 0;
                  if (hasResidual) {
                    const resetRes = await ctx.store.setDeviceGateEnabled(false);
                    if (!resetRes.ok) {
                      sec.error = resetRes.error;
                      ctx.rerender();
                      return;
                    }
                    sec.status = resetRes.data;
                  }
                  const res = await ctx.store.createAdminInvite();
                  if (sec.phase.kind !== "ONBOARD_NOTICE") return;
                  if (!res.ok) {
                    sec.error = res.error;
                    ctx.rerender();
                    return;
                  }
                  sec.phase = { kind: "ONBOARD_WAIT_QR", invite: res.data };
                  startInvitePoll(sec, ctx, res.data.inviteId);
                  ctx.rerender();
                })();
              },
              {
                className: "btn btn--primary btn--sm",
                attrs: { "data-action": "device-onboarding-next" },
              },
            ),
            touchButton(
              doc,
              "キャンセル",
              () => {
                stopInvitePoll(sec, ctx);
                sec.error = null;
                sec.phase = { kind: "IDLE" };
                ctx.rerender();
              },
              {
                className: "btn btn--secondary btn--sm",
                attrs: { "data-action": "device-onboarding-cancel" },
              },
            ),
          ]),
        ],
      );

    case "ONBOARD_WAIT_QR":
      return el(
        doc,
        "div",
        {
          className: "qr-modal-box",
          attrs: { "data-testid": "device-auth-qr-step" },
        },
        [
          el(doc, "p", {
            className: "device-auth-step-title",
            text: "Step 2 / 3: 管理用スマホを登録（QR を読み取り）",
          }),
          el(doc, "p", {
            className: "form-hint",
            text: "標準ブラウザ（シークレット不可）で読み取ってください。登録が完了すると自動で Step 3 へ進みます。",
          }),
          buildSafeQrElement(doc, phase.invite.qrSvg),
          el(doc, "div", {
            className: "qr-invite-url",
            text: phase.invite.inviteUrl,
            attrs: { "data-testid": "admin-invite-url" },
          }),
          el(doc, "p", {
            className: "form-hint",
            text: "スマホでの登録完了を自動確認中...（10 分間・1 回限り有効）",
          }),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(doc, "キャンセル", () => cancelOnboardingAndReset(sec, ctx), {
              className: "btn btn--secondary btn--sm",
              attrs: { "data-action": "device-onboarding-cancel" },
            }),
          ]),
        ],
      );

    case "ONBOARD_CAR_PIN": {
      const nameInput = el(doc, "input", {
        className: "text-input",
        attrs: {
          type: "text",
          maxlength: "32",
          placeholder: "例: Model Y 前席",
          "data-testid": "device-onboarding-name-input",
        },
      }) as HTMLInputElement;
      nameInput.value = phase.deviceName;
      nameInput.addEventListener("input", () => {
        phase.deviceName = nameInput.value;
      });

      const pinInput = el(doc, "input", {
        className: "text-input",
        attrs: {
          type: "password",
          inputmode: "numeric",
          maxlength: "8",
          placeholder: "現在の PIN（4〜8 桁）",
          "data-testid": "device-onboarding-pin-input",
        },
      }) as HTMLInputElement;
      pinInput.value = phase.pin;
      pinInput.addEventListener("input", () => {
        phase.pin = pinInput.value;
      });

      const pinlessBtn = touchButton(
        doc,
        phase.pinless ? "次回から PIN 省略: ON" : "次回から PIN 省略: OFF（既定）",
        () => {
          phase.pinless = !phase.pinless;
          ctx.rerender();
        },
        {
          className: phase.pinless ? "btn btn--primary btn--sm" : "btn btn--secondary btn--sm",
          attrs: { "data-action": "device-onboarding-pinless-toggle" },
        },
      );

      return el(
        doc,
        "div",
        {
          className: "device-auth-panel",
          attrs: { "data-testid": "device-auth-pin-step" },
        },
        [
          el(doc, "p", {
            className: "device-auth-step-title",
            text: "Step 3 / 3: 管理用スマホ登録を確認しました。この車両を登録して ON にします",
          }),
          el(doc, "div", { className: "form-row" }, [
            el(doc, "label", { className: "form-label", text: "この車載端末の名前（任意）" }),
            nameInput,
          ]),
          el(doc, "div", { className: "form-row" }, [
            el(doc, "label", { className: "form-label", text: "現在の PIN コード" }),
            pinInput,
          ]),
          el(doc, "div", { className: "row-actions" }, [pinlessBtn]),
          el(doc, "p", {
            className: "form-hint",
            text: "PIN を認証してこのブラウザを承認済み端末に登録すると同時に、デバイス認証を ON にします（キャンセルすると OFF のまま）。",
          }),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              phase.submitting ? "登録中..." : "この車両を登録してデバイス認証を ON にする",
              () => {
                if (phase.submitting) return;
                if (!isValidPin(phase.pin)) {
                  sec.error = "PIN は 4〜8 桁の半角数字で入力してください。";
                  ctx.rerender();
                  return;
                }
                phase.submitting = true;
                sec.error = null;
                ctx.rerender();
                void ctx.store
                  .completeDeviceOnboarding({
                    pin: phase.pin,
                    deviceName: phase.deviceName,
                    pinless: phase.pinless,
                  })
                  .then((res) => {
                    if (!res.ok) {
                      phase.submitting = false;
                      sec.error = res.error;
                      ctx.rerender();
                      return;
                    }
                    sec.status = res.data.gate;
                    sec.error = null;
                    sec.phase = { kind: "IDLE" };
                    ctx.rerender();
                  });
              },
              {
                className: "btn btn--primary btn--sm",
                disabled: phase.submitting,
                attrs: { "data-action": "device-onboarding-complete" },
              },
            ),
            touchButton(doc, "キャンセル", () => cancelOnboardingAndReset(sec, ctx), {
              className: "btn btn--secondary btn--sm",
              disabled: phase.submitting,
              attrs: { "data-action": "device-onboarding-cancel" },
            }),
          ]),
        ],
      );
    }

    case "DISABLE_CONFIRM":
      return el(
        doc,
        "div",
        {
          className: "device-auth-panel",
          attrs: { "data-testid": "device-auth-disable-confirm" },
        },
        [
          el(doc, "p", {
            className: "device-auth-step-title",
            text: "デバイス認証を OFF にして初期化しますか？",
          }),
          el(
            doc,
            "ul",
            { className: "device-auth-notices" },
            [
              "登録済みの管理用スマホ・承認済み車載端末・保留中の申請・未使用の招待はすべて削除されます。",
              "既存の Cookie と PIN 省略ログイン設定はすべて無効化されます。",
              "再度 ON にする場合は、注意事項確認 → スマホ QR 登録 → 車載 PIN 登録を最初からやり直してください。",
            ].map((text) => el(doc, "li", { text })),
          ),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              "初期化して OFF にする",
              () => {
                sec.error = null;
                void ctx.store.setDeviceGateEnabled(false).then((res) => {
                  if (res.ok) {
                    sec.status = res.data;
                    sec.phase = { kind: "IDLE" };
                  } else {
                    sec.error = res.error;
                  }
                  ctx.rerender();
                });
              },
              {
                className: "btn btn--danger btn--sm",
                attrs: { "data-action": "device-gate-confirm-off" },
              },
            ),
            touchButton(
              doc,
              "キャンセル",
              () => {
                sec.error = null;
                sec.phase = { kind: "IDLE" };
                ctx.rerender();
              },
              {
                className: "btn btn--secondary btn--sm",
                attrs: { "data-action": "device-gate-cancel" },
              },
            ),
          ]),
        ],
      );

    case "EXTRA_INVITE_QR":
      return el(
        doc,
        "div",
        {
          className: "qr-modal-box",
          attrs: { "data-testid": "admin-invite-qr-modal" },
        },
        [
          el(doc, "p", {
            className: "form-hint",
            text: "10 分間・1 回限り有効。標準ブラウザ（シークレット不可）で読み取り、登録後の /pair/admin/ をブックマークしてください。",
          }),
          buildSafeQrElement(doc, phase.invite.qrSvg),
          el(doc, "div", {
            className: "qr-invite-url",
            text: phase.invite.inviteUrl,
            attrs: { "data-testid": "admin-invite-url" },
          }),
          el(doc, "div", { className: "row-actions" }, [
            touchButton(
              doc,
              "閉じる",
              () => {
                sec.phase = { kind: "IDLE" };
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
  }
}
