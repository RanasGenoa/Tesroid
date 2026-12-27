// Spec: docs/specs/01-auth-security.md#2.5 (AC-27) — 明示停止後の自動 DEVICE ログイン抑止フラグを URL hash のみで管理する。
const PAUSED_HASH_TOKEN = "paused=1";

interface LocationLike {
  hash?: string;
  pathname?: string;
  search?: string;
  reload?: () => void;
  replace?: (url: string) => void;
}

interface HistoryLike {
  replaceState?: (data: unknown, unused: string, url?: string | null) => void;
}

// 実ブラウザでは location / history は Window・Window.prototype 上のアクセッサであり descriptor の .value では取得できない。
function getLocation(): LocationLike | undefined {
  try {
    return (globalThis as { location?: LocationLike }).location;
  } catch {
    return undefined;
  }
}

function getHistory(): HistoryLike | undefined {
  try {
    return (globalThis as { history?: HistoryLike }).history;
  } catch {
    return undefined;
  }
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

export function navigateToPairingPage(): boolean {
  const loc = getLocation();
  if (typeof loc?.replace === "function") {
    loc.replace("/pair/");
    return true;
  }
  return false;
}
