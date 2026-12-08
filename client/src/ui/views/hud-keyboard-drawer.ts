import type { SpecialKey } from "@tesroid/shared";
import { el, touchButton } from "../dom.js";
import { showToast } from "../toast-view.js";
import type { HudBarKernel } from "./hud-bar-kernel.js";

export function buildKeyboardDrawer(
  k: HudBarKernel,
  doc: Document,
  disabled: boolean,
): HTMLElement {
  const drawer = el(doc, "div", {
    className: "hud-drawer",
    attrs: { "data-testid": "drawer-keyboard" },
  });

  const input = el(doc, "input", {
    className: "virtual-keyboard-input",
    attrs: {
      type: "text",
      placeholder: "車載キーボードで文字を入力...",
      "data-testid": "virtual-keyboard-input",
    },
  });
  input.style.userSelect = "text";
  input.value = k.keyboardDraft();
  input.disabled = disabled;
  input.addEventListener("input", () => {
    k.setKeyboardDraft(input.value);
  });

  const KEY_TOAST_LABELS: Partial<Record<SpecialKey, string>> = {
    Enter: "Enter ⏎",
    Tab: "Tab ⇥ (フォーカス移動)",
    Backspace: "⌫ (削除)",
  };
  const sendKey = (key: SpecialKey) => {
    k.store.sendInputKey(key);
    showToast(doc, KEY_TOAST_LABELS[key] ?? key, "info", 1_000);
  };

  const row = el(doc, "div", { className: "keyboard-drawer-row" }, [
    input,
    touchButton(
      doc,
      "送信",
      () => {
        if (k.keyboardDraft().length > 0) {
          k.store.sendInputText(k.keyboardDraft());
          k.setKeyboardDraft("");
          showToast(doc, "テキストを仮想ブラウザへ送信しました", "success");
          k.rerender();
        }
      },
      {
        className: "btn btn--primary",
        disabled,
        attrs: { "data-action": "keyboard-send" },
      },
    ),
    touchButton(doc, "Enter ⏎", () => sendKey("Enter"), {
      className: "btn",
      disabled,
      attrs: { "data-action": "keyboard-enter" },
    }),
    touchButton(doc, "⌫", () => sendKey("Backspace"), {
      className: "btn",
      disabled,
      attrs: { "data-action": "keyboard-backspace" },
    }),
    touchButton(doc, "Tab ⇥", () => sendKey("Tab"), {
      className: "btn",
      disabled,
      attrs: { "data-action": "keyboard-tab" },
    }),
    touchButton(
      doc,
      "閉じる",
      () => {
        k.store.closeDrawer();
      },
      { className: "btn", attrs: { "data-action": "drawer-close" } },
    ),
  ]);

  drawer.appendChild(row);
  return drawer;
}
