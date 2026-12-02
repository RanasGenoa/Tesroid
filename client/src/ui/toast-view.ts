// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-07) — 下部中央のアプリ共通トースト。
// 車載は完全タッチオンリーのため、ネイティブダイアログの代替として 1 操作 1 回の確認応答を返す。

export type ToastKind = "info" | "success" | "error";

const TOAST_AUTO_DISMISS_MS = 2_800;
const TOAST_MAX_VISIBLE = 3;

const TOAST_ICONS: Record<ToastKind, string> = {
  info: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  success: '<polyline points="20 6 9 17 4 12"/>',
  error:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" x2="12" y1="9" y2="13"/><line x1="12" x2="12.01" y1="17" y2="17"/>',
};

const toastHosts = new WeakMap<Document, HTMLElement>();

function ensureHost(doc: Document): HTMLElement | null {
  const existing = toastHosts.get(doc);
  if (existing !== undefined && existing.parentNode !== null) {
    return existing;
  }
  const body = doc.body;
  if (body === undefined || body === null) {
    return null;
  }
  const host = doc.createElement("div");
  host.className = "toast-host";
  host.setAttribute("data-testid", "app-toast-host");
  body.appendChild(host);
  toastHosts.set(doc, host);
  return host;
}

export function showToast(
  doc: Document,
  message: string,
  kind: ToastKind = "info",
  durationMs: number = TOAST_AUTO_DISMISS_MS,
): void {
  const container = ensureHost(doc);
  if (container === null) {
    return;
  }
  while (container.children.length >= TOAST_MAX_VISIBLE) {
    container.removeChild(container.children[0] as Node);
  }

  const toast = doc.createElement("div");
  toast.className = `toast toast--${kind}`;
  toast.setAttribute("data-testid", "app-toast");
  const icon = doc.createElement("span");
  icon.className = "toast__icon";
  icon.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TOAST_ICONS[kind]}</svg>`;
  const text = doc.createElement("span");
  text.className = "toast__text";
  text.textContent = message;
  toast.appendChild(icon);
  toast.appendChild(text);
  container.appendChild(toast);

  globalThis.setTimeout(() => {
    if (toast.parentNode !== null) {
      toast.parentNode.removeChild(toast);
    }
  }, durationMs);
}
