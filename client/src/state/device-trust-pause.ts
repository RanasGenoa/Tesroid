// Spec: docs/specs/01-auth-security.md#2.5 (AC-27) — 明示停止後の自動 DEVICE ログイン抑止フラグを URL hash のみで管理する。
const PAUSED_HASH_TOKEN = "paused=1";

interface LocationLike {
  hash?: string;
  pathname?: string;
  search?: string;
  reload?: () => void;
}

interface HistoryLike {
  replaceState?: (data: unknown, unused: string, url?: string | null) => void;
}

function getLocation(): LocationLike | undefined {
  return Object.getOwnPropertyDescriptor(globalThis, "location")?.value as LocationLike | undefined;
}

function getHistory(): HistoryLike | undefined {
  return Object.getOwnPropertyDescriptor(globalThis, "history")?.value as HistoryLike | undefined;
}

export function isPausedLocationHash(): boolean {
  const hash = getLocation()?.hash ?? "";
  return hash.includes(PAUSED_HASH_TOKEN);
}

export function markPausedLocationHash(): void {
  const loc = getLocation();
  if (loc === undefined) {
    return;
  }
  const current = loc.hash ?? "";
  if (current.includes(PAUSED_HASH_TOKEN)) {
    return;
  }
  const nextHash = `#${PAUSED_HASH_TOKEN}`;
  const history = getHistory();
  if (typeof history?.replaceState === "function") {
    history.replaceState(null, "", `${loc.pathname ?? "/"}${loc.search ?? ""}${nextHash}`);
    return;
  }
  loc.hash = nextHash;
}

export function clearPausedLocationHash(): void {
  const loc = getLocation();
  if (loc === undefined || !(loc.hash ?? "").includes(PAUSED_HASH_TOKEN)) {
    return;
  }
  const history = getHistory();
  if (typeof history?.replaceState === "function") {
    history.replaceState(null, "", `${loc.pathname ?? "/"}${loc.search ?? ""}`);
    return;
  }
  loc.hash = "";
}

export function triggerLocationReload(): void {
  getLocation()?.reload?.();
}
