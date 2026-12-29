import {
  buildOnlineHelpUrl,
  ONLINE_HELP_BASE_URL,
  resolveOnlineHelpVersionSegment,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";

describe("仕様 07 AC-33: バージョン別オンラインヘルプ URL 解決", () => {
  it("SemVer 文字列から major.minor ベースのバージョンセグメントを解決する", () => {
    expect(resolveOnlineHelpVersionSegment("2.4.0")).toBe("v2.4");
    expect(resolveOnlineHelpVersionSegment("v2.4.1-rc.1")).toBe("v2.4");
    expect(resolveOnlineHelpVersionSegment("3.0.2")).toBe("v3.0");
  });

  it("未指定・不正なバージョン文字列は latest へフォールバックする", () => {
    expect(resolveOnlineHelpVersionSegment(null)).toBe("latest");
    expect(resolveOnlineHelpVersionSegment(undefined)).toBe("latest");
    expect(resolveOnlineHelpVersionSegment("")).toBe("latest");
    expect(resolveOnlineHelpVersionSegment("dev-branch")).toBe("latest");
  });

  it("ベース URL・バージョンセグメント・ページパスから正規 URL を組み立てる", () => {
    expect(buildOnlineHelpUrl("2.4.0")).toBe(`${ONLINE_HELP_BASE_URL}/v2.4/`);
    expect(buildOnlineHelpUrl("2.4.0", "/quickstart")).toBe(
      `${ONLINE_HELP_BASE_URL}/v2.4/quickstart`,
    );
    expect(buildOnlineHelpUrl(null)).toBe(`${ONLINE_HELP_BASE_URL}/latest/`);
  });
});
