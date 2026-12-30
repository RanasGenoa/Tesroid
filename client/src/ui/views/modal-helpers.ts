import { el } from "../dom.js";
import { ICONS, svgSpan } from "../icons.js";

export const MODAL_KEYPAD_KEYS: readonly {
  readonly value: string;
  readonly label: string;
  readonly cls: string;
}[] = [
  { value: "1", label: "1", cls: "keypad-btn" },
  { value: "2", label: "2", cls: "keypad-btn" },
  { value: "3", label: "3", cls: "keypad-btn" },
  { value: "4", label: "4", cls: "keypad-btn" },
  { value: "5", label: "5", cls: "keypad-btn" },
  { value: "6", label: "6", cls: "keypad-btn" },
  { value: "7", label: "7", cls: "keypad-btn" },
  { value: "8", label: "8", cls: "keypad-btn" },
  { value: "9", label: "9", cls: "keypad-btn" },
  { value: "クリア", label: "C", cls: "keypad-btn keypad-btn--clear" },
  { value: "0", label: "0", cls: "keypad-btn" },
  { value: "⌫", label: "⌫", cls: "keypad-btn keypad-btn--backspace" },
];

export function closeIconButton(
  doc: Document,
  onClick: () => void,
  action = "close-modal",
): HTMLElement {
  const btn = el(
    doc,
    "button",
    {
      className: "btn modal-close-btn",
      attrs: { type: "button", "aria-label": "閉じる", "data-action": action },
    },
    [svgSpan(doc, ICONS.close)],
  );
  btn.addEventListener("click", onClick);
  return btn;
}

export function powerActionButton(
  doc: Document,
  iconSvg: string,
  label: string,
  className: string,
  action: string,
  disabled: boolean,
  onClick: () => void,
): HTMLButtonElement {
  const btn = el(
    doc,
    "button",
    {
      className: `btn power-action-btn ${className}`,
      attrs: { type: "button", "data-action": action },
    },
    [svgSpan(doc, iconSvg), el(doc, "span", { text: label })],
  );
  if (disabled) {
    btn.disabled = true;
  }
  btn.addEventListener("click", onClick);
  return btn;
}
