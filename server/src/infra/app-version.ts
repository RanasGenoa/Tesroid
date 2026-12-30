import fs from "node:fs";

let cachedAppVersion: string | null | undefined;

export function resolveServerAppVersion(): string | null {
  if (cachedAppVersion !== undefined) {
    return cachedAppVersion;
  }
  try {
    const pkgUrl = new URL("../../package.json", import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgUrl, "utf8")) as { version?: unknown };
    cachedAppVersion =
      typeof parsed.version === "string" && parsed.version.trim().length > 0
        ? parsed.version.trim()
        : null;
  } catch {
    cachedAppVersion = null;
  }
  return cachedAppVersion;
}
