// 仕様 06 AC-06: managed policy による infobar 恒久抑止と廃止済みフラグの非依存（Dockerfile 焼き込みの機械保証）
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildChromeLaunchArgs } from "../../src/domains/browser/launch-args.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function defaultLaunchArgs(): readonly string[] {
  return buildChromeLaunchArgs({
    display: ":99",
    locale: "ja-JP",
    timezone: "Asia/Tokyo",
    userDataDir: "/tmp/tesroid-profile",
    pulseSocketPath: "/tmp/pulse-socket",
    cdpPort: 9222,
    initialUrl: "https://example.com/",
    viewport: { width: 1280, height: 720 },
    vaapiRenderNode: null,
  });
}

describe("仕様 06 AC-06 managed policy による infobar 恒久抑止", () => {
  it("Dockerfile が managed policy へ CommandLineFlagSecurityWarningsEnabled=false を焼き込む", () => {
    const dockerfile = readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
    const policyWrites = [
      ...dockerfile.matchAll(
        /printf '(\{[^']*?\})\\n?' > (\/etc\/opt\/chrome\/policies\/managed\/\S+)/g,
      ),
    ];
    expect(policyWrites).toHaveLength(1);
    const write = policyWrites[0];
    if (write === undefined) {
      throw new Error("unreachable");
    }
    const [, policyJson, policyPath] = write;
    if (policyJson === undefined || policyPath === undefined) {
      throw new Error("baked managed policy path or JSON is missing");
    }
    expect(policyPath).toBe("/etc/opt/chrome/policies/managed/tesroid.json");
    expect(JSON.parse(policyJson)).toEqual({
      CommandLineFlagSecurityWarningsEnabled: false,
    });
  });

  it("現行 Chrome で廃止済みで無効な --disable-infobars は起動引数に含まれない", () => {
    const args = defaultLaunchArgs();
    expect(args).not.toContain("--disable-infobars");
    expect(args).toContain("--no-sandbox");
  });
});

describe("仕様 06 AC-15 安定化フラグ --test-type", () => {
  it("起動引数に --test-type が常に含まれ、廃止済みの --disable-infobars は含まれない", () => {
    const args = defaultLaunchArgs();
    expect(args).toContain("--test-type");
    expect(args).not.toContain("--disable-infobars");
  });
});

describe("仕様 06 AC-16 スロットル・メトリクス群の非含有", () => {
  it("起動引数に書き換え期のスロットル・メトリクス群を含まない", () => {
    const args = defaultLaunchArgs();
    expect(args).not.toContain("--disable-background-timer-throttling");
    expect(args).not.toContain("--disable-renderer-backgrounding");
    expect(args).not.toContain("--disable-backgrounding-occluded-windows");
    expect(args).not.toContain("--metrics-recording-only");
  });
});
