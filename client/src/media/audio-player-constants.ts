// 音声再生パイプラインの固定パラメータ（仕様 04 §2.2/§2.3 の閾値 SSOT）。
// 純粋状態機械・スケジューラ・デコーダサブモデルの共通参照。
export const AUDIO_PLAYER_CONSTANTS = {
  sampleRate: 48_000,
  channels: 2,
  defaultGain: 0.88,
  declickFadeMs: 1,
  initialCushionMs: 160,
  underrunGapMs: 40,
  underrunRebufferMs: 80,
  scheduleLookaheadMs: 25,
  maxScheduleLookaheadMs: 500,
  maxBufferedMs: 45_000,
  // 音声先走り保持: 映像進行よりこの値を超えて先行する音声はスケジュールしない（仕様 04 AC-14）。
  videoLeadHoldMs: 8_000,
  // stale 破棄は再生地点よりこの値超遅れた場合のみ。発動時は ≤60 ms 地点まで一括再同期する（≤1.5s ジッタでは絶対に破棄しない）。
  staleDropBehindMs: 1_500,
  staleResyncLeadMs: 60,
} as const;
