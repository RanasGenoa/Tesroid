import { ONLINE_HELP_BASE_URL } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { buildServerOnlineHelpInfo } from "../src/interfaces/http/help-info.js";

describe("仕様 07 AC-33: サーバー側オンラインヘルプ情報と QR SVG 生成", () => {
  it("SemVer バージョンからバージョン別 URL と SVG QR コードを生成する", async () => {
    const info = await buildServerOnlineHelpInfo("2.4.0");
    expect(info.appVersion).toBe("2.4.0");
    expect(info.docsVersion).toBe("v2.4");
    expect(info.url).toBe(`${ONLINE_HELP_BASE_URL}/v2.4/`);
    expect(info.latestUrl).toBe(`${ONLINE_HELP_BASE_URL}/latest/`);
    expect(info.qrSvg).toContain("<svg");
  });

  it("バージョン未指定時は latest URL と SVG QR コードを返す", async () => {
    const info = await buildServerOnlineHelpInfo(null);
    expect(info.docsVersion).toBe("latest");
    expect(info.url).toBe(`${ONLINE_HELP_BASE_URL}/latest/`);
    expect(info.qrSvg).toContain("<svg");
  });
});
