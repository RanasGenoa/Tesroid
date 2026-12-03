import { evaluateSessionContinuation } from "@tesroid/shared";
import { describe, expect, it } from "vitest";

describe("Spec 02 AC-08 セッション継続判定表（共有正典）", () => {
  const table: ReadonlyArray<{
    name: string;
    hasConnectedPrimaryAuthority: boolean;
    isReloadGraceActive: boolean;
    sessionContinuationTokenHeld: boolean;
    expected: "CONTINUE" | "NEW_SWITCH";
  }> = [
    {
      name: "一時断（1006）で継続トークン保持中・権限接続なし・リロード猶予なし → CONTINUE",
      hasConnectedPrimaryAuthority: false,
      isReloadGraceActive: false,
      sessionContinuationTokenHeld: true,
      expected: "CONTINUE",
    },
    {
      name: "接続中の PRIMARY 権限あり（4009 置換経路） → NEW_SWITCH",
      hasConnectedPrimaryAuthority: true,
      isReloadGraceActive: false,
      sessionContinuationTokenHeld: true,
      expected: "NEW_SWITCH",
    },
    {
      name: "接続中の ACTING_PRIMARY 権限あり（降格経路） → NEW_SWITCH",
      hasConnectedPrimaryAuthority: true,
      isReloadGraceActive: false,
      sessionContinuationTokenHeld: false,
      expected: "NEW_SWITCH",
    },
    {
      name: "リロード猶予（1001 由来 3 秒）開始中 → NEW_SWITCH",
      hasConnectedPrimaryAuthority: false,
      isReloadGraceActive: true,
      sessionContinuationTokenHeld: true,
      expected: "NEW_SWITCH",
    },
    {
      name: "明示的切断で継続トークン消去済み → NEW_SWITCH",
      hasConnectedPrimaryAuthority: false,
      isReloadGraceActive: false,
      sessionContinuationTokenHeld: false,
      expected: "NEW_SWITCH",
    },
  ];

  for (const row of table) {
    it(row.name, () => {
      expect(
        evaluateSessionContinuation({
          hasConnectedPrimaryAuthority: row.hasConnectedPrimaryAuthority,
          isReloadGraceActive: row.isReloadGraceActive,
          sessionContinuationTokenHeld: row.sessionContinuationTokenHeld,
        }),
      ).toBe(row.expected);
    });
  }
});
