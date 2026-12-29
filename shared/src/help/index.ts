export const ONLINE_HELP_GITHUB_OWNER = "ranasgenoa";
export const ONLINE_HELP_GITHUB_REPO = "Tesroid";
export const ONLINE_HELP_BASE_URL = `https://${ONLINE_HELP_GITHUB_OWNER}.github.io/${ONLINE_HELP_GITHUB_REPO}`;

export interface OnlineHelpInfoResponse {
  readonly appVersion: string | null;
  readonly docsVersion: string;
  readonly url: string;
  readonly latestUrl: string;
  readonly qrSvg: string;
}

const SEMVER_MAJOR_MINOR_RE = /^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/;

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-33)
export function resolveOnlineHelpVersionSegment(appVersion?: string | null): string {
  if (typeof appVersion !== "string") {
    return "latest";
  }
  const trimmed = appVersion.trim();
  const match = SEMVER_MAJOR_MINOR_RE.exec(trimmed);
  if (match === null) {
    return "latest";
  }
  return `v${match[1]}.${match[2]}`;
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-33)
export function buildOnlineHelpUrl(
  appVersion?: string | null,
  pagePath = "",
  baseUrl = ONLINE_HELP_BASE_URL,
): string {
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "") || ONLINE_HELP_BASE_URL;
  const segment = resolveOnlineHelpVersionSegment(appVersion);
  const cleanPath = pagePath.trim().replace(/^\/+/, "");
  if (cleanPath.length === 0) {
    return `${normalizedBase}/${segment}/`;
  }
  return `${normalizedBase}/${segment}/${cleanPath}`;
}
