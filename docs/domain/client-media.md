# ドメインモデル: クライアント再生エンジン（client-media）

<!-- 本書は DDD モデリング合意記録（Phase 5 スライス案）であり、コードを含まない。要件の正典は docs/specs/04-client-playback-avsync.md（AC-01〜AC-12）、層構造と Port 契約の正典は docs/architecture.md §2 にあり、本書はそれらに優先しない。 -->

## 1. コンテキスト定義とスコープ

- 責任:
  - 映像（AVCC/H.264 単一仕様・Annex-B フォールバックなし、`epoch-gate.ts` L67-73）と音声（Opus 48kHz ステレオ）の WebCodecs デコード、`<canvas>` 2D（`{ alpha: false, desynchronized: true }`、`video-decoder.ts` L503）へのゼロコピー描画と、デコード済みオブジェクト（`VideoFrameLike` / `AudioDataLike`）の全経路 100% `close()` 解放。
  - `streamEpoch` 境界隔離（`StreamEpochGate`、デコーダ `decoderGen` / `probeGen` ゲート）とキーフレームゲート。
  - `LiveVideoQueue` / `CatchupVideoQueue` の LIVE/CATCHUP キュー分離（GOP 単位破棄 `frame-queues.ts` L195-211、live-jump flush `liveJumpToLatestKeyframe()` L216-236）。
  - 音声 Web Audio スケジューリング（初期クッション 160ms、underrun 判定 >40ms、デクリックフェード、8s 先走り保持、stale 1.5s 一括破棄）— 本書の機械化主対象。
  - `MasterSyncClock` による単一マスタークロック同期の単一評価ループ（strict 1x 予定時刻保持、PLL マイクロ同期 45ms デッドバンド、±150ms DROP_LATE、1,500ms ライブエッジ再アンカー、音声アンカーの外挿窓 1.5s / 音声アンカーの 10s での破棄）。
  - `PlaybackController` による共有 `StreamingState` 単一遷移関数の実行シェル、`PLAYBACK_FEEDBACK` 送信、`PlaybackStatsSnapshot` 集計。
- 振る舞いの正典（観測可能 AC）: `client/test/playback-avsync.test.ts` の describe — 「Spec 04 AC-01 ゼロコピー描画と 100% 解放」(L527)、「AC-02 streamEpoch 境界保護とキーフレームゲート」(L602)、「AC-03 LIVE/CATCHUP キュー分離」(L767; AC-07 の音声アンダーラン保護・Opus 再送冪等の it はこのブロック内 L768)、「AC-04 統一マスタークロック同期と 4 秒以内収束」(L1019)、「AC-05 真のドリフト観測」(L1218)、「AC-08 完了イベント起点の音声自己持続供給」(L1484)、「AC-06 strict 1x ペーシング」(L1525)、「AC-10 PLL マイクロ同期」(L1569)、「AC-13 CATCHUP 蓄積キューの GOP 単位破棄と live-jump flush」(L1588)、「AC-14 音声先走り保持と stale 一括破棄」(L1638)、「§2.3 音声アンカー外挿の窓制限」(L1701)、「AC-04 ライブエッジ再アンカー安全網」(L1717)、「AC-09 UI 全域ポインタ解禁」(L1770)、および「Spec 08 AC-01 メトリクス集計と WS 送信」(L1316)、「Spec 08 AC-02 テレメトリ audio/av_sync イベント送信」(L1373)。
- スコープ外（明示的に他コンテキストへ委譲）:
  - 視聴状態 `StreamingState` の遷移定義そのものとセレクタ（`shared/src/state/streaming-fsm` の `transitionStreamingState` / `selectQueueKind`。本書は client 内部の下位状態のみ）。
  - WS 転送・再接続（`client/transport`）、入力注入（`client/input`）、HUD・設定表示（`client/ui`）、メトリクス集計・WS 送信側（`client/observability`、仕様 08）。
  - Ogg demux・エンコード（`client/src/media/` に OggParser は存在しない。`ls` 検証済み。音声はサーバー側 OggOpus 分割済みの `MediaFrame` を消費）。
- 対応ディレクトリ: `client/src/media/`（`audio-player.ts` 788 行 / `playback-controller.ts` 753 行 / `video-decoder.ts` 545 行 / `sync-clock.ts` 439 行 / `frame-queues.ts` 237 行 / `ports.ts` 185 行 / `epoch-gate.ts` 131 行 / `index.ts`）

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| ストリーム世代 ID | `streamEpoch` | 配信リセット等に単調増加する世代。全フレーム・キュー・デコーダ出力の遮断根拠 | `generationId`, `epochId` |
| ストリーミング状態 | `StreamingState`（`STANDBY`/`INTERACTIVE`/`LIVE`/`CATCHUP`/`BUFFER_HOLD`） | 共有の排他的判別ユニオン（`playback-controller.ts` L106） | `isLive` 等 bool 群 |
| 同期ポリシー | `SyncPolicy`（`NONE`/`DIRECT_LOW_LATENCY`/`MASTER_CLOCK`）、セレクタ `selectSyncPolicy`（L76-89） | `StreamingState` からの純粋射影 | 「低遅延モード」等の別概念 |
| 音声マスタークロック | `MasterSyncClock` / `MasterClockSnapshot`（`source`: `LOCAL_AUDIO`/`PRIMARY_REF`/`NONE`） | プライマリ音声実再生時刻（セカンダリはプライマリ基準 PTS 追従）を唯一の時刻基準とする単一モデル | 「映像基準クロック」 |
| strict 1x 予定 | `plannedRenderAtMs` / `plannedPtsUs`（`sync-clock.ts` L85-86） | 前フレーム予定描画時刻 + 実 PTS 差分で進む厳密 1.0x 予定。同一フレーム再評価では予定保持（L221-224）。連鎖は実キュー内容に対するもの限り有効で、予定フレームが非描画経路（eviction/DROP_LATE）で除去されたら無効化（仕様 04 §2.3 計画妥当性、AC-24/25） | 「次回描画時刻推定」 |
| PLL マイクロ同期 | `pllDeadzoneMs`(45) / `pllMaxShiftMsPerFrame`(0.75) / `pllLargeMaxShiftMsPerFrame`(2.0)（L24-28） | デッドバンド外のみ毎フレーム速度微小補正。再評価時スキップ（L235）で非累積 | 「音ズレ補正パッチ」 |
| ライブエッジ再アンカー | `reAnchorThresholdMs`（1,500ms、L31） | 前方大ズレ安全網。予定を破棄して即描画窓へ（L212-215） | 「タイムスタンプ再同期」 |
| 音声アンダーラン | テレメトリイベント `underrun`（`audio-player.ts` L655） | 再生スケジュール gap > 40ms（`underrunGapMs` L27, L648）のみ発動 | `stall`, glitch |
| アンダーラン復帰 | テレメトリイベント `resume`（L681） | 80ms 再バッファ（`underrunRebufferMs` L28）充足での再生再開 | `restart` |
| stale 一括破棄 | テレメトリイベント `stale_drop`（L617）、`dropStaleChunks()`（L594-619） | 再生地点 >1.5s 遅れ時のみ、+60ms 地点まで一括再同期 | `trim`, `prune` |
| 音声先走り保持 | `videoLeadHoldMs`(8,000) / `setVideoProgressPtsUs` / `videoProgressPtsUs` | 映像進行より 8s 超先行する音声はスケジュールしない（L694-702） | 「音声先読み」 |
| 映像バッファリング保留 | `setHoldForVideoBuffering` / `holdForVideoBuffering` | `JitterState.isBuffering` 起点の音声一時保留。450ms（`stallCushionMaxMs`）で自動解除 | `pause`, `buffering` |
| デクリックフェード | `needsDeclickFade` / `applyDeclickFadeIn`（1ms 線形） | 再生・復帰最初のチャンクのみの角取り | 「フェードインフラグ」 |
| 適応ジッタ | `JitterState`（`adaptiveDelayMs` / `stallCushionMs` / `isBuffering`、`sync-clock.ts` L12-16） | 到着間隔・RTT 分散から算出する映像/音声対称の追加遅延 | 「ネットワーク不安定フラグ」 |
| キーフレームゲート | `waitingForKeyframe` / `EpochGateDecision`（`epoch-gate.ts`） | 新世代の最初キーフレームまでデルタ破棄 | 「コールドスタート状態」 |
| デコーダ世代 | `decoderGen` / `probeGen` | 非同期デコーダ出力の世代遮断トークン（音声 L332/L554、映像 L306/L338） | 「リセット回数」 |
| GOP キー対応表 | `pendingKeyFlags`（`video-decoder.ts` L266） | 入力 PTS→キーフラグ照合（出力の GOP 境界判定専用） | 「キーキャッシュ」 |
| ライブジャンプ | `liveJumpToLatestKeyframe()`（`frame-queues.ts` L216） | LIVE 復帰時、蓄積内最新キー以降のみ残す明示 flush（evictedCount 非計上） | 「全破棄 flush」 |
| デコード前圧縮パケットキュー | `PreDecodePacketQueue`（Plan 003 設計名・未実装） | 圧縮 AVCC パケットのみ保持する一時保持層。CATCHUP 先読み蓄積の唯一の所在（仕様 04 §2.1 改定） | 「圧縮バッファ」「pre-buffer」 |
| 圧縮映像パケット | `EncodedVideoPacket`（Plan 003 設計名・未実装） | 不変 VO `{ streamEpoch, ptsUs, isKeyframe, payload(AVCC), byteLength }`。復号オブジェクトは構造的に含まれない | 「raw フレーム」「chunk」 |
| 総投入深度 | `calculateVideoFeedDepthLimit(targetFps)`（Plan 003 設計名・`shared/src/geometry/watermarks.ts` へ移設予定） | LIVE 側の pre-decode 滞留 + `decodeQueueSize` の一律上限基準（30fps=14、60fps は `[14,24]` クランプ） | 「デコードキュー上限」、サーバー側 `maxQueueFrames` との混同 |
| 蓄積ヘッドルーム | `clientAccumulateHeadroomMs` / `calculateClientAccumulateMaxDepthMs`（`shared/src/geometry/watermarks.ts`） | CATCHUP/BUFFER_HOLD の圧縮蓄積破棄窓がサーバー供給窓（実効ウィンドウ）を超える余裕。サポート FPS すべてで GOP 2 本分以上（既定 `4,000 ms`）。供給窓との 0ms 衝突による GOP 間引きの定常発振を解消（Plan 004） | 「拡張バッファ」「追加マージン」 |

## 3. ドメインイベントとコマンド

| 名称 | 種別（command / event） | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `StreamingEvent`（`STREAM_RESET` 等） | command | `client/state` / `resetForNewEpoch`（`playback-controller.ts` L349-367） | `newStreamEpoch` | `StreamingState` | 済（`shared` `transitionStreamingState` のまま。変更禁止） |
| `INTERACTION_TIMEOUT` | event | 操作タイマー（L703-709） | delayMs | `StreamingState` | 済（同上） |
| `GESTURE_UNLOCK` | command | UI ポインタ解禁 → `unlockAudioOnGesture`（L341-346）→ `unlock()` | — | AudioPlayer（新） | 不可（視聴状態ではなく音声再生の下位状態。共有 FSM は経由しない） |
| `MUTE_ON` / `MUTE_OFF` | command | `setAudioEnabled` → `setMuted`（L335-338） | — | AudioPlayer（新） | 不可（同上） |
| `OPUS_CONFIG_ACK` / `OPUS_CONFIG_REJECT` | event | `configure()` の非同期プローブ結果（音声 L340-378） | `streamEpoch`, `decoderGen` | AudioPlayer（新） | 不可 |
| `DECODER_ERROR` | event | デコーダ `onError`（音声 L362-366） | `decoderGen` | AudioPlayer（新） | 不可 |
| `CHUNK_DECODED` | event | `handleDecodedAudioData`（L546） | PCM chunk（ptsUs/durationUs） | AudioPlayer（新） | 不可 |
| `UNDERRUN_DETECTED` | event | `drainSchedule` の gap >40ms 判定（L648） | gapMs | AudioPlayer（新） | 不可 |
| `CUSHION_REACHED` | event | クッション + 適応遅延充足（L667-679） | anchor PTS/ctxTime | AudioPlayer（新） | 不可 |
| `VIDEO_HOLD_ON` / `VIDEO_HOLD_OFF` | command | `JitterState.isBuffering` → `setHoldForVideoBuffering`（L513） | — | AudioPlayer（新） | 上位の `BUFFER_HOLD` は済（`StreamingState` 側）。音声保留そのものは共有 FSM 集約不可 |
| `HOLD_TIMEOUT` | event | `armHoldReleaseTimer`（450ms、L769-780） | — | AudioPlayer（新） | 不可 |
| `EPOCH_RESET` | command | `resetForNewEpoch` / epoch gate 検知（L493-502, L271-274） | `newStreamEpoch` | AudioPlayer（新） | 不可（上位経路は `STREAM_RESET` として済） |
| `DISPOSE` | command | `dispose()`（L505-518） | — | AudioPlayer（新） | 不可 |
| `ENCODED_PACKET` | command | intake 入口ゲート（epoch→CONFIG→キーフレームゲート）受理 → pre-decode 投入（Plan 003） | `EncodedVideoPacket` | PreDecodePacketQueue（新） | 不可（デコード投入層の下位。共有 FSM は経由しない） |
| `FEED_DECODER` | effect | 投入計画純関数 `planPreDecodeFeeds` の宣言的決定（Plan 003） | `ptsUs`, `isKeyframe` | 映像デコーダパイプライン | 不可 |
| `PRE_DECODE_OVERFLOW` | event | 圧縮層の byte/duration 予算超過（Plan 003） | 超過 GOP 境界 | PreDecodePacketQueue | 不可（破棄は GOP 単位のみ、AC-13 改定） |
| `LIVE_JUMP` | effect | 既存共有 FSM 効果 `FLUSH_CATCHUP_QUEUE` の実行シェル拡張。圧縮層は最新キーフレームへジャンプ保持、復号後キューは目標より後方の全フレームを破棄（Plan 003・仕様 04 §2.1） | 最新 key `ptsUs` | PreDecodePacketQueue + 復号後キュー | 集約済（FSM のイベント・効果名は無変更、実行対象のみ拡張） |

- 宣言的副作用（遷移関数が返し、薄いシェルだけが実行）: `RESUME_AUDIO_CONTEXT` / `SCHEDULE_CHUNK(whenSec, fadeIn)` / `STOP_ALL_SOURCES` / `CLEAR_PCM_QUEUE` / `DISCARD_STALE(resyncTargetUs)` / `ARM_HOLD_TIMER` / `CANCEL_HOLD_TIMER` / `REBUILD_DECODER` / `EMIT_TELEMETRY(underrun|resume|stale_drop)`。
- `executeStreamingEffect` の既存 effects（`FLUSH_CATCHUP_QUEUE`, `ADVANCE_EPOCH_AND_RESET`, `ARM/CANCEL_INTERACTION_TIMER`, `BROADCAST_STATE` 等、`playback-controller.ts` L428-452）は変更しない。

## 4. 集約と不変条件

### 現状実証: `AudioPlayerPipeline` の無秩序なライフサイクル状態変数 7 個（`audio-player.ts`）

| # | 変数 | 行 | 設定/解除箇所 | 問題 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `configured` | L260 | true: L372 / false: L364, L376, L397, L500 | デコーダ構成状態が再生状態と直交したまま独立 bool |
| 2 | `disposed` | L261 | true: L506 | 全メソッドの頭で個別にガード散在（L297, L312, L384, L553 等） |
| 3 | `muted` | L269 | L402-403 | `playing` と無関係に true を取り得る |
| 4 | `holdForVideoBuffering` | L272 | true: L444 / false: L452, L641, L765, L776 | hold 状態が 2 変数（下表 #7 + `holdTimer` L274）へ分散 |
| 5 | `playing` | L278 | L649, L676, L758 | アンカー 3 変数（`anchorCtxTimeSec` L282 / `anchorPtsUs` L283 / `lastScheduledEndPtsUs` L284）の存在条件を型が保証しない |
| 6 | `needsDeclickFade` | L279 | L650, L711, L759 | underrun 遷移との結合が慣習（L649-650） |
| 7 | `holdStartedAtMs: number \| null` | L273 | L445, L453, L635, L642, L766, L777 付近 | nullable が hold 状態の第 2 フラグを兼用（L633-643 の 450ms 判定） |

- 明示 bool 6 個 + nullable フラグ 1 個（付随して `holdTimer` L274）で合計 7 のライフサイクル状態変数。`muted && playing`、`disposed && holdForVideoBuffering`、`playing && !configured` 等の不正組合せを型が表現していない。
- 状態変更経路: 現状は `drainSchedule()`（L621-737）内の複合 if で場当たり的に同時更新。→ 単一純粋遷移関数 `transitionAudioPlayerState(state, event) => { nextState, effects }`（`assertNever` 完全網羅）へ集約し、`drainSchedule` は副作用実行シェルへ薄化する。

### 集約: AudioPlayer（`AudioPlayerPipeline`、外部公開 API 不変）

- 集約ルート: `AudioPlayerPipeline`（公開メソッド `unlock`/`configure`/`decode`/`setMuted`/`setGain`/`setAdaptiveDelayMs`/`setVideoProgressPtsUs`/`setHoldForVideoBuffering`/`getPlaybackPtsUs`/`getBufferedMs`/`getUnderrunCount`/`resetForNewEpoch`/`dispose` は変更禁止）
- 内部メンバー: `pcmQueue`（`QueuedPcmChunk`）、`activeSources`、`ctx`/`gainNode`、デコーダアダプタ
- 排他的判別ユニオン（ライフサイクル。§7 裁定 1 で確定）: `CLOSED` ｜ `STOPPED { needsDeclickFade, rebufferThresholdMs }` ｜ `SCHEDULED { anchor { ctxTimeSec, ptsUs, lastScheduledEndPtsUs }, nextScheduleCtxTimeSec, hold?: { startedAtMs, timerHandle } }`。ミュートは本ユニオンに含めず出力ゲートの射影とし、デコーダ構成（`configured` + `decoderGen` + `decoder.state`）は独立サブモデル。
- 純粋セレクタ: 出力受付可否（世代・mute・disposed 統合）、スケジュール可否、`getPlaybackPtsUs` 相当（アンカー + `ctx.currentTime` 線形 + `lastScheduledEndPtsUs` 天井）、`getBufferedMs` 相当
- 不変条件（常に真でなければならない制約）:
1. 音声再生速度は常に `playbackRate = 1.0`（L724）。ピッチ変更・タイムストレッチ禁止。
2. アンカー 3 変数は `SCHEDULED` 状態の payload にのみ存在し、`STOPPED`/`MUTED`/`CLOSED` では構造上不存在（underrun 時 L652-653、clear 時 L762-764 と同等）。
3. underrun 判定は gap > 40ms（`underrunGapMs` L27, L648）のみ。40ms 未満は anchor を gap 分だけ平行移動（L659-664）して再バッファしない（AC-07/エッジケース 4）。
4. 同一 `streamEpoch` の Opus 設定再送は冪等（L317-324）。無音ギャップを作らない（AC-07）。
5. 旧 `streamEpoch` / 旧 `decoderGen` の出力は例外なく `close()` 後破棄（L552-558, `safeCloseAudioData` L53-59）。
6. 映像進行（`videoProgressPtsUs`）より 8s 超先行する chunk はスケジュールしない（L694-702、仕様 04 AC-14）。最大滞留 45s（`maxBufferedMs` L31）。
7. stale 破棄は再生地点 >1.5s 遅れの chunk が 1 つでも存在する場合のみ、+60ms まで一括（L594-619）。1.5s 以内のジッタでは絶対に破棄しない。
8. hold（`VIDEO_HOLD_ON`）中は 450ms（`stallCushionMaxMs`）タイムアウトまでスケジュール停止。hold 状態は単一 payload（`startedAtMs` + タイマーハンドル）で保持し、複数フラグへ分解しない。
9. `onended` 起点の再スケジュールで自己持続供給し、無音窓を作らない（L727-731、AC-08）。
10. 状態表現に新規の独立 boolean 状態フラグを設けない（AGENTS.md §3.1 No Boolean Soup）。
- 状態変更経路: 遷移関数へのイベント投入のみ（bool フラグでの状態表現は不可）

### 集約: PreDecodePacketQueue（Plan 003 設計、未実装。オーナー合意 2026-12-03 D1〜D5）

- 集約ルート: `PreDecodePacketQueue`（`client/src/media/pre-decode-queue.ts`、新設）
- 内部メンバー: 順序付き `EncodedVideoPacket` 列、実 payload byte 計数、PTS 深度算出（先頭→末尾 + 末尾フレーム長）
- 入口ゲート（D5）: intake の `routeMediaFrame` は epoch ゲート評価・CONFIG パケットの即時 `configure` 適用（enqueue しない）・キーフレームゲートのみを担当し、キューはアクティブ epoch のキーフレーム以降のパケットのみ保持する。`epochChanged` では既存パイプライン reset と同一経路で `reset(newStreamEpoch)`。
- 蓄積・投入方針（純粋セレクタ入力。状態そのものは共有 `StreamingState` FSM が保持）:
  - `LIVE` / `INTERACTIVE`: pre-decode 滞留 + `decodeQueueSize` の総投入深度 ≤ `calculateVideoFeedDepthLimit(targetFps)`（30fps=14、60fps は `round(fps/3)` を `[14,24]` へクランプ）。定数と純粋計算は `shared/src/geometry/watermarks.ts` へ移設し、client 側 `avcc-parse.ts` の `VIDEO_DECODER_CONSTANTS` と `video-decoder-pipeline.ts` の `getMaxQueueLimit` 内計算は同時削除（SSOT）。
  - `CATCHUP` / `BUFFER_HOLD`: 圧縮パケットを破棄窓 `calculateClientAccumulateMaxDepthMs(targetBufferMs)`（PTS 深度 = 目標バッファ深度 + 蓄積ヘッドルーム、shared SSOT）と `ringBufferMaxBytes`（48 MiB・実 byte）まで蓄積し、復号後描画スロットの空きへ GOP 境界から順次投入する。
- 不変条件（常に真でなければならない制約）:
1. キューは圧縮 payload のみ保持し、復号オブジェクト（`VideoFrameLike`）は構造的に存在しない（AC-20）。
2. `CATCHUP` / `BUFFER_HOLD` 蓄積の予算超過の破棄は次のキーフレーム境界までの GOP 単位のみ。キーフレーム未着の間は待機し途中破棄は起きない（AC-13 改定）。このポリシーを LIVE 側に適用しない（次項が LIVE の飽和政策）。
3. 単一 epoch: 旧 epoch パケットは混入せず、`resetForNewEpoch` で全層を閉じる（AC-02 回帰）。
4. LIVE 側の総投入深度は `calculateVideoFeedDepthLimit(targetFps)` を超えない（AC-21）。飽和時は未投入の完全 GOP があれば古いものから破棄し（ドロップ計上）、なければ次のキーフレーム到達まで到着を受理せずそのキーフレームから再開する（キーフレームゲート再武装相当）。intake 側「delta かつ `decodeQueueSize` ≥ max で即破棄」特別ゲートは廃止し、同一の観測意味を pre-decode 入口の GOP 安全政策として実装する（D3）。
5. live-jump は圧縮層（最新キー以降のみ保持）と描画スロット（`dropOlderThan(latestKeyPtsUs)`）の両層へ適用される。
6. `PLAYBACK_FEEDBACK.videoBufferedMs` = pre-decode PTS 深度 + 復号後キュー PTS 深度。サーバー側の追っかけ間隔・BUFFER_HOLD占有率評価（仕様 03 §2.6）は無変更。
7. デコーダエラー回復（150 ms 再生成・SPS/PPS 再構成）中は圧縮蓄積を保持し、最終キーフレーム境界から再投入する。epoch 変更時はリセット経路で全層を閉じる。
8. **供給窓と破棄窓の厳密分離**: 破棄窓 `calculateClientAccumulateMaxDepthMs` はサーバー供給窓（`CatchupFlowProfile.effectiveWindowMs`、仕様 03 §2.4）より常に厳密に大きい（差 ≥ 2 GOP）。供給・再生ともに 1.0x の平衡状態では蓄積 PTS 深度は実効ウィンドウ直下で収束し破棄窓に到達しないため、予算超過による GOP 破棄は 0 件となる（仕様 04 AC-23、docs/plans/004-catchup-equilibrium.md）。
9. **投入深度実測の完全性**: 投入ゲートが読む「デコーダ同時投入数」は生成済み・未 delivery の出力フレームを含む実測値でなければならない（仕様 04 §2.1、AC-26）。`decodeQueueSize` 単独では WebCodecs の出力生成＝キュー除去と delivery タスク実行の窓だけ過小計上され、描画スロット容量超過投入 → 先頭 eviction が供給速度で持続する。
- 状態変更経路: キューのメソッド（`enqueue` / `planFeeds` / `discardOldestGops` / `liveJump` / `reset`）経由のみ。視聴状態の遷移は共有 FSM の単一遷移関数のまま本集約はセレクタ入力としてのみ読む。
- 随伴変更（D4）: 復号後 `CatchupVideoQueue` は byte/duration 上限管理を本層へ移管し、フレーム数上限のみの浅い描画スロットへ縮小する。`LiveVideoQueue` の 16 枠上限と同期ステップ・PLL・strict 1x 給源設計は無変更。

### 集約: PlaybackController（責務分割定義）

- 集約ルート: `PlaybackController`（`PlaybackControllerPort` 実装、`ports.ts` L171-185。公開 API 変更禁止）
- 内部メンバー（スライス案）:
  - **シェル（コントローラ本体に残す）**: 構築結線、`dispatchStreamingEvent` + `executeStreamingEffect`（L174-227, L428-452）、`handleMediaFrame` ルーティング（epoch gate → CONFIG → decode、L230-288）、`resetForNewEpoch`、`dispose`。
  - **同期ステップスライス**: `runSyncStep` / `stepDirectLowLatency` / `stepMasterClockSync` / `renderQueuedFrame` + 描画タイマー（L494-640）。`MasterSyncClock` 評価と canvas 描画実行のみ。視聴状態を持たない（`StreamingState` はシェルから読み取り専用で受け取る）。
  - **フィードバックスライス**: `sendFeedbackIfDue` + feedback タイマー（L642-678, L733-751）。`transport` へ `PLAYBACK_FEEDBACK` を送る唯一経路。
  - **統計スライス**: FPS ウィンドウ・ドロップ/エラー delta・`PlaybackStatsSnapshot` 組み立て（L369-393, L696-701）。仕様 08 AC-01 の観測点。
  - 各スライス ≤400 行、スライス間の共有可変状態は不変 VO の受け渡しに限定（分割配置は §7 裁定 3 で確定）。
- 不変条件:
1. `StreamingState` の遷移は `dispatchStreamingEvent` → `transitionStreamingState` の 1 経路のみ（L174-227）。QUEUE_KIND 分岐（L178/L186/L231/L455）は `selectQueueKind` セレクタ限定。
2. 映像フレームは取得後全経路 100% `close()`: 描画時 `Canvas2DRenderer.renderFrame` finally（`video-decoder.ts` L521-527）、キュー退避（`frame-queues.ts` L93/L101/L127/L232）、旧世代出力（`video-decoder.ts` L338-344）、ゲート拒否（`playback-controller.ts` L474-476）。GPU リーク 0（AC-01）。
3. canvas context は `getContext("2d", { alpha: false, desynchronized: true })` のみ（L503）。`<video>` はソース・生成物に 0 件。
4. 同期目的で破棄した映像フレームは例外なく `droppedFramesDelta` / observer へ計上（L255-259, L486-490, L540-542, L600-605。AC-04）。
5. `PLAYBACK_FEEDBACK` は `ACTIVE` かつ `PRIMARY` 権威のときのみ（§7 裁定 5 の `ControllerLifecycle` ユニオンに対する純粋セレクタ 1 経路。セカンダリからの送信・リセット要求禁止、仕様 02/04 AC-11）。
6. 描画予定は `syncClock.evaluateVideoFrame`（`sync-clock.ts` L203-277）の単一評価のみ。閾値特例パッチ（60ms ゲート等）の新設禁止。同一フレーム再評価で `plannedRenderAtMs` を保持し PLL シフトを累積させない（L221-235、AC-10）。予定フレームが非描画経路（スロット eviction、DROP_LATE）で除去された場合は計画状態を無効化し、マスタクロック導出へ戻す（計画妥当性、AC-24/25）。
7. 音声クロック参照は `getPlaybackPtsUs()` → `updateLocalAudioClock()` の受け渡し 1 経路のみ（L503-506）。
8. 描画間隔は実 PTS 差分（strict 1x、`immediateRenderWindowMs` 2ms、`minRenderIntervalMs` 8ms、AC-06）。
- 状態変更経路: シェルのイベント投入のみ。スライスは状態変更 API を公開しない。

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `QueuedVideoFrame`（frame-queues.ts L4-10） | `streamEpoch`, `ptsUs`, `isKeyframe`, `frame`, `receivedAtMs` | readonly レコード。世代+PTS で一意識別 |
| `EpochGateDecision`（epoch-gate.ts L9-13） | `accept`, `epochChanged`, `waitingForKeyframe` | readonly。純粋評価結果 |
| `FrameSyncEvaluation`（sync-clock.ts L6-10） | `action`（`RENDER_NOW`/`WAIT`/`DROP_LATE`）, `waitMs`, `signedDriftMs` | readonly。符号付き真のドリフトを隠蔽しない（AC-05） |
| `JitterState`（sync-clock.ts L12-16） | `adaptiveDelayMs`, `stallCushionMs`, `isBuffering` | readonly 射影 |
| `MasterClockSnapshot`（ports.ts L22-26） | `audioPlaybackPtsUs`, `source`, `valid` | readonly。外挿窓判定込み |
| `PlaybackStatsSnapshot`（ports.ts L9-20） | `renderedFps` 等 10 項目 | readonly delta（取得でゼロクリアは集約側の観測仕様） |
| `QueueBufferMetrics`（frame-queues.ts L12-16） | `count`, `bufferedMs`, `estimatedBytes` | readonly 集計 |
| `ParsedAvccConfig`（video-decoder.ts L34-37） | `codec`, `description` | AVCC 単一仕様の解析結果 |
| `QueuedPcmChunk`（audio-player.ts L46-51） | `ptsUs`, `durationUs`, `left`, `right` | PCM チャンク不変 |

- 他コンテキストへ公開する DTO / イベント / Port（`shared/` の型または `architecture.md` §2.3 の契約に限定）:
  - `PlaybackControllerPort`（`ports.ts` L171-185）— `client/state` のみ経由で呼ぶ制御面。
  - `PlaybackObserverPort`（L159-169）— 観測事象を observability へ橋渡しする狭い Port（仕様 08 §2.1）。
  - ブラウザ境界 Port fake 面: `VideoDecoderFactory` / `AudioDecoderFactory` / `AudioContextFactory` / `ClientClock` — テストでの唯一の注入境界。
  - `client/ui` へは直接公開なし（`client/state` 制御面経由のみ、architecture.md §2.1 依存マトリクス）。

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約（Port 名 / DTO / イベント） | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| `client/transport` | 消費 | `ClientClock` / `ClientTimerHandle`（`playback-controller.ts` L21-26 import）、`WsTransportPort.sendBinary` | §2.3 に client 用 Port 行なし（§2.1 依存マトリクス「`client/media` … `transport` Port」行が根拠） |
| `shared/src/state`・protocol | 消費 | `StreamingState` / `StreamingEvent` / `StreamingEffect`、`transitionStreamingState`、`selectQueueKind`、`MediaFrame`、`VIDEO_FLAG`/`AUDIO_FLAG`、`STREAM_BOUNDS`、`CATCHUP_FLOW_CONSTANTS` | §2.3 表外（§2.2 規則 3・7 が根拠） |
| `client/state` | 提供 | `PlaybackControllerPort` 全メソッド、`onStateChange(streamingState)` コールバック（L52） | §2.1「`client/state` は media 制御面のみ」 |
| `client/observability`（app 結線） | 提供 | `PlaybackObserverPort` の `emitTelemetry("audio", underrun|resume|stale_drop)`（音声 L617/L655/L681）と `recordThrottledSync("av_drift"|"video_long_wait")`（L594-614） | §2.1 行 + 仕様 08 §2.1/§2.2 |
| サーバー配信系（間接・データ面のみ） | 消費/送出 | AVCC 単一入力（旧 Annex-B フォールバックなし、epoch-gate.ts L66-73）、Opus 設定再送冪等、`PrimarySyncMetadata`（セカンダリ、L291-299）、`encodeClientControlFrame` の `PLAYBACK_FEEDBACK` | 仕様 02 §2.4 / 03 / 04 §2.1 |

## 7. 確定済み裁定（旧・未決事項。オーナー合意 2026-11-29）

1. **AudioPlayer 状態ユニオンの粒度**: 2 層分離を採る。ライフサイクルは排他的判別ユニオン（`CLOSED` / `STOPPED { needsDeclickFade }` / `SCHEDULED { anchor, nextScheduleCtxTimeSec, hold? }`）で保持し、デコーダ構成（`configured` + `decoderGen` + `decoder.state`）は独立サブモデル、ミュートは出力可否のゲート射影として寿命と直交させる。直交組合せを単一ユニオンに押し込めてイベント順序を強制しない。ゲート射影は純粋セレクタのみで読み書きし、独立 boolean 状態フラグの新設は引き続き禁止（AGENTS.md §3.1）。
2. **音声クロックの所有権境界**: 現状維持。アンカー 3 変数は `AudioPlayerPipeline` が保持し、1.5s 外挿窓 / 10s アンカー破棄（`sync-clock.ts`）の評価は `MasterSyncClock` 側が受け取り値に対して行う現行の受け渡し経路（`updateLocalAudioClock`）を維持する。Phase 5 の振る舞い不変制約（AC-04 詳細 describe 含む）を壊さない最小変更の側を選ぶ。
3. **PlaybackController スライスの置き方**: 同期ステップスライス / フィードバックスライス / 統計スライスの 3 本を `client/src/media/` 同ディレクトリ内モジュールへ移設し、`PlaybackController` は単一入口（既存 `playback-avsync.test.ts` 全 describe の結線不変）として残す。移設モジュールは private 結線限定で公開 API を増やさない。

### Phase 7G 追加裁定（playback-controller.ts 753 行分割 + 権威ユニオン統合。オーナー合意 2026-11-30、Plan-First 承認）

4. **トラック判定**: 構造分割（facade + sync-step / feedback の 2 本）に裁定 5 のユニオン統合を含むため、本 PR は純機械分割ではなく「振る舞い不変の例外」とする。外部観測挙動は同一に保つが、新規型・純粋セレクタと新規 AC テスト（仕様 04 AC-11 / AC-12）を伴うため、DoD のテスト件数一致は適用せず、PR 本文に AC↔テスト対応表を記載して追跡する。共有 FSM `StreamingState` と `transitionStreamingState` は不変。
5. **`ControllerLifecycle` ユニオン統合（P7-2 実行）**: 独立 boolean 2 個（`isPrimaryAuthority` / `disposed`）を廃し、域内 private の排他的判別ユニオン `{ kind: "ACTIVE"; authority: "PRIMARY" | "SECONDARY" } | { kind: "DISPOSED" }` へ統合する。全処ガードは `kind === "DISPOSED"` 判定へ集約し、配信リセット要求と `PLAYBACK_FEEDBACK` の権威判定は純粋セレクタ（`ACTIVE` かつ `PRIMARY` でのみ true）1 経路のみが担う。`setPrimaryAuthority` は `DISPOSED` 状態で何もしない（AC-12）。`audioEnabled` は出力ゲート射影のまま寿命軸と直交なので統合対象外（裁定 1 のミュート扱いと同様）。
6. **スライス配置の更新（裁定 3 の置換）**: 実装は facade + `playback-kernel.ts`（狭い中介契約）+ `playback-sync-step.ts`（`runSyncStep` / `stepDirectLowLatency` / `stepMasterClockSync` / `renderQueuedFrame`）+ `playback-feedback.ts`（`sendFeedbackIfDue` と feedback タイマーのスケジュールロジック）の構成とする。統計系（FPS ウィンドウ・ドロップ/エラー delta・`PlaybackStatsSnapshot` 組み立て）は観測点の所在を明確化するため facade に残す（裁定 3 の統計スライス本は取り下げ）。全可変フィールド・3 タイマー・サブシステム所有は facade がインスタンス単位で単一所有し、スライスは状態レス関数として kernel 経由でのみ触れる。`selectSyncPolicy` / `SyncPolicy` は sync-step モジュールへ移設し、元経路から re-export して barrel・`client/state` の import 経路を不変とする。
7. **DoD**: biome 整形後 facade ≤400 行・全ファイル ≤450 行。既存テストは無変更で PASS（件数ベースライン 30 files / 197 tests に新規ファイルの分だけ増加し、増加分は AC-11 / AC-12 の describe のみ）。リテラル multiset 突合はユニオン統合に伴う型・セレクタ名の追加のみ許容し、その他（閾値・文字列）は差分ゼロ。await 段数不変（同期経路は全て同期呼び出し、`unlockAudioOnGesture` の async は現状同一）。車載不変条件（`<video>` ゼロ・`desynchronized`・100% `close()`）は guardrail と AC-01 テストで担保。

### Phase 7G-B 追加裁定（facade DoD 達成のためのスライス追加抽出。オーナー合意 2026-11-30、裁定 6 の改訂）

8. **初回 4 単位分割では facade ≤400 を達成できないため、同一実装 PR 内でスライス 3 本を追加する**: 4 単位構成（裁定 6）の実測で facade が 594 行となり DoD（≤400・全ファイル ≤450）を超過した。これを構造的に解消するため、`playback-frame-intake.ts`（メディアフレーム投入ルーティングとデコード済みフレームのキュー投入）、`playback-streaming-shell.ts`（視聴状態 FSM の実行シェル: `dispatchStreamingEvent` 本体・効果実行・配信リセット要求バリデーション・インタラクションタイマー）、`playback-stats.ts`（FPS ウィンドウ剪定と統計スナップショット構築の純関数）を抽出する。全可変状態・3 タイマー・サブシステムの単一所有は facade のまま（統計フィールドも facade 所有とし、stats は kernel 経由の読み取りのみ）。ドロップフレーム計上は kernel の `noteDroppedFrames(count)` 1 経路へ集約する（リテラル `1` 3 箇所の差分はこの等価集約によるもの）。裁定 3・6 のスライス本数の記述は本書により改訂される。公開契約は無変更（barrel は facade の re-export 経由のみ）。

### P0-4 デコード前圧縮パケットキュー裁定（オーナー合意 2026-12-03、Plan 003・D1〜D5）

9. **スコープ（D1）**: 映像のみ。音声は仕様 04 §2.2 のジッタバッファ（圧縮 Opus・初期 160 ms・最大滞留 45 s）がデコード前圧縮保持の役割を既に担っており、対称実装は SSOT 違反として行わない。
10. **LIVE 上限の数値化（D2）**: pre-decode 滞留 + `decodeQueueSize` の総投入深度で一律上限とし、既存 maxQueueLimit 予算（30fps=14、60fps は `[14,24]` クランプ）を移管・統合して `shared/src/geometry/watermarks.ts` の単一正典とする。独立した小上限の新設はしない。
11. **既存のデコード飽和ドロップ（D3）**: intake 側「delta かつ `decodeQueueSize` ≥ max で即破棄」特別ゲートは削除し、圧縮層の GOP 安全バックプレッシャへ統合する（症状パッチの廃止）。
12. **復号後 `CatchupVideoQueue` の行方（D4）**: 構造は残し浅い描画スロットへ縮小する。byte/duration 上限管理は pre-decode 層へ移管し二重管理を撤去する。描画スケジュールの給源が復号フレームであることは変わらない。
13. **epoch/CONFIG 評価の配置（D5）**: pre-decode 入口で epoch ゲート → CONFIG 即時適用 → キーフレームゲートへ一元化する。intake にゲートを残した後段に pre-decode を置く設計は採らない。

### P5-D1 供給平衡是正裁定（Plan 004 案 (a-1)。オーナー承認は先行仕様 PR #187 で取得中）

14. **窓分離（案 a-1 ①）**: accumulate 方針の `maxDepthMs = targetBufferMs` 直書きを廃し、`calculateClientAccumulateMaxDepthMs`（= 目標バッファ深度 + `clientAccumulateHeadroomMs` 固定 `4,000 ms`。サポート FPS すべてで GOP 2 本分以上）を参照する。ヘッドルームはゲート開閉の GOP 粒度・バースト（16 枚/tick）・フィードバック遅延による超過入りの吸収のみを担い、目標深度そのものは不変。サーバー供給側（`catchup-pacer.ts` / `slice-join-catchup.ts`）は変更しない。
15. **CATCHUP 完了意味論（案 a-1 ②）**: `B > targetBufferMs` の平衡は無欠落タイムシフト継続とし、ライブ端復帰は明示操作のみ。`B ≤ targetBufferMs` は `CATCHUP_DRAINED` 自動遷移 + live-jump flush（音声同時追従は #186 の AC-22 機構、evictedCount 非計上、スキップ ≤ B+1 GOP）で自動復帰する。AGY 追加提案⑤（同一 epoch `LIVE` 通知を `CATCHUP_DRAINED` へマッピングし FLUSH を削除）は不採用: 効果なしの場合、backlog が LIVE 側総投入深度上限（14 枚）収束の GOP 間引き（ドロップ計上）で消化され欠落が増える。現行 `SESSION_ACTIVATED` マッピングを維持し意味論のみ仕様へ明文化する。
16. **却下案**: (a-2) 無操作での強制 LIVE 復帰は `B − targetBufferMs` 分の強制スキップを伴い仕様 03 AC-03 / AC-17 の 25〜30 秒無欠落保護と衝突。(b) サーバー realtime レート切替検出による自己復帰は、保存則下でその信号が存在せず検出不能。(c) `targetBufferMs` を下げる帯域適応は 0ms 衝突と保存則を解消せず AC-17 保証を壊す。詳細は docs/plans/004-catchup-equilibrium.md §2.3。
