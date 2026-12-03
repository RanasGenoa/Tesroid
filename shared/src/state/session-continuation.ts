// 一時切断中のプライマリセッション継続引き継ぎの単一判定（仕様 02 §2.2）。
// 判定は既存のセッション状態のみで構成し、端末識別・リング内部条件を参照しない
// （視聴位置の復元可否は 03 §2.4 の追っかけ条件側が持つ）。
export type SessionContinuationDecision = "CONTINUE" | "NEW_SWITCH";

export interface PrimaryRejoinInput {
  readonly hasConnectedPrimaryAuthority: boolean;
  readonly isReloadGraceActive: boolean;
  readonly sessionContinuationTokenHeld: boolean;
}

export function evaluateSessionContinuation(
  input: PrimaryRejoinInput,
): SessionContinuationDecision {
  // 接続中の権限（PRIMARY / ACTING_PRIMARY）がある場合は従来の排他置換（4009）経路。
  if (input.hasConnectedPrimaryAuthority) {
    return "NEW_SWITCH";
  }
  // リロード猶予中は 1001 由来の別セッション保護中。PIN ログインは従来通り新規ログイン扱い。
  if (input.isReloadGraceActive) {
    return "NEW_SWITCH";
  }
  // 明示的切断・自動スリープ移行で継続トークンが消去済みなら新規切替。
  if (!input.sessionContinuationTokenHeld) {
    return "NEW_SWITCH";
  }
  return "CONTINUE";
}
