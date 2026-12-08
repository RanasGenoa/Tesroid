# ドメインモデル: クライアント再生エンジン（client-media）

<!-- 本書は DDD モデリング合意記録であり、コードを含まない。要件の正典は docs/specs/04-client-playback-avsync.md（AC-01〜AC-32）および docs/specs/08-observability.md（AC-07/AC-08 の破棄内訳・付帯診断）、層構造と Port 契約の正典は docs/architecture.md §2 にあり、本書はそれらに優先しない。 -->

## 1. コンテキスト定義とスコープ

- 責任:
  - 映像（AVCC/H.264 単一仕様・Annex-B フォールバックなし、`epoch-gate.ts` L66）と音声（Opus 48kHz ステレオ）の WebCodecs デコード、`<canvas>` 2D（`{ alpha: false, desynchronized: true }`、`canvas-renderer.ts` L15）へのゼロコピー描画と、デコード済みオブジェクト（`VideoFrameLike` / `AudioDataLike`）の全経路 100% `close()` 解放。
  - `streamEpoch` 境界隔離（`StreamEpochGate`、音声 `decoderGen`/`probeGen`・映像 `decoderGen` ゲート）とキーフレームゲート。
  - デコード前圧縮パケット層 `PreDecodePacketQueue`（`pre-decode-queue.ts`、純粋方針関数 `pre-decode-policy.ts`）。CATCHUP 先読み蓄積の唯一の所在で、GOP 単位破棄・live-jump・総投入深度上限を担う。
  - 復号後 `LiveVideoQueue` / `CatchupVideoQueue` の LIVE/CATCHUP 描画スロット分離（`frame-queues.ts`。CATCHUP 側はフレーム数上限のみの浅いスロットで、byte/duration 管理は圧縮層が持つ。live-jump flush は `FLUSH_CATCHUP_QUEUE` シェルの単一経路で圧縮層 `liveJump()` を優先し、圧縮層にキーフレームが無い場合のみスロット層 `liveJumpToLatestKeyframe()` をフォールバック目標として呼ぶ。両者は同一 VO `LiveJumpResult { dropped, jumpTargetPtsUs }` を返し、目標は音声同時追従（AC-22）と同期クロックの `clearLocalAudioClock()` へ伝達される）。
  - 音声 Web Audio スケジューリング（初期クッション 160ms、underrun 判定 >40ms、デクリックフェード、8s 先走り保持、stale 1.5s 一括破棄、LIVE_BOUND の underrun 復帰剪定）— 純粋状態機械 `audio-player-state.ts` + 実行シェル `audio-playback-scheduler.ts` + デコーダ構成サブモデル `audio-decoder-subsystem.ts` の 3 層構成。
  - 音声 backlog 方針 `AudioBacklogPolicy`（`LIVE_BOUND` / `ACCUMULATE`）をクライアントバッファ方針 `ClientBufferingMode` からの純粋射影として毎ステップ供給し、剪定・再アンカーの発火条件を型で決める。
  - `MasterSyncClock` による単一マスタークロック同期の単一評価ループ（strict 1x 予定時刻保持、PLL マイクロ同期 45ms デッドバンド、後方 −150ms DROP_LATE、前方 1,500ms `REANCHOR_LIVE` ライブエッジ再アンカーと音声同時再アンカー（有効性は `ClientBufferingMode` からの純粋射影 `LiveEdgeReanchorPolicy` でゲート: `LOW_LATENCY` の `LIVE` のみ ALLOW、それ以外 SUPPRESS、AC-34/AC-39）、音声アンカーの外挿窓 1.5s / 10s での破棄、非描画除去による計画無効化 `invalidateRenderPlanUpTo`）。
  - `PlaybackController` による共有 `StreamingState` 単一遷移関数の実行シェル、`PLAYBACK_FEEDBACK` 送信（`videoBufferedMs` = 復号後スロット + pre-decode PTS 深度）、`PlaybackStatsSnapshot` 集計、`DropReason` 5 値の層別破棄内訳計上。
- 振る舞いの正典（観測可能 AC）: `client/test/playback-avsync.test.ts` の describe — 「Spec 04 AC-01 ゼロコピー描画と 100% 解放」(L528)、「AC-02 streamEpoch 境界保護とキーフレームゲート」(L603)、「AC-03 LIVE/CATCHUP キュー分離」(L769)、「AC-04 統一マスタークロック同期と 4 秒以内収束」(L1025)、「AC-05 真のドリフト観測」(L1224)、「Spec 08 AC-01 メトリクス集計と WS 送信」(L1324)、「Spec 08 AC-02 テレメトリ audio/av_sync イベント送信」(L1381)、「AC-08 完了イベント起点の音声自己持続供給」(L1492)、「AC-06 strict 1x ペーシング」(L1533)、「AC-10 PLL マイクロ同期」(L1577)、「AC-13 live-jump flush（復号後描画スロット層）」(L1596)、「AC-20 CATCHUP 実効蓄積深度の目標先行深度到達」(L1629)、「AC-13 live-jump flush の圧縮蓄積層への適用」(L1679)、「AC-22 live-jump flush への音声同時追従」(L1737)、「AC-14 音声先走り保持と stale 一括破棄」(L1808)、「§2.3 音声アンカー外挿の窓制限」(L1871)、「AC-04 ライブエッジ再アンカー安全網」(L1887)、「AC-09 UI 全域ポインタ解禁」(L1942)、「AC-15 音声再生スケジュール枯渇時のアイドル判定」(L1997)、「AC-16 短時間トランスポート中断からの自動復帰」(L2017)、「AC-18 トランスポート再接続時の再生パイプライン再初期化」(L2103)、「AC-19 映像フォールバック外挿の境界付き再アンカー」(L2211)、「仕様 08 AC-07 破棄理由別内訳の計上一致」(L2231)、「仕様 08 AC-08 av_drift イベントの付帯診断フィールド」(L2302)、「AC-24 描画スロット eviction による計画無効化」(L2376)、「AC-25 DROP_LATE 時の計画リセット対称性」(L2420)、「AC-27 LIVE 中の複数回 underrun 後の音声クロック収束」(L2439)、「AC-28 ライブエッジ再アンカーの音声同時再アンカー」(L2571)、「Spec 04 AC-38 LOSSLESS 圧縮蓄積耐性と低遅延境界の分離」、「Spec 04 AC-39 LOSSLESS のライブエッジ再アンカー・音声剪定抑止」、「Spec 04 AC-40 映像ローカルバッファ統計の単一正典一致」。補助テストファイル — `pre-decode-policy.test.ts`（AC-21 総投入深度上限と GOP 安全飽和政策 / AC-13 圧縮層の GOP 単位破棄と live-jump / AC-20 深度・バイト計測）、`pre-decode-queue.test.ts`（AC-21 集約経路・受理ゲートのモード横断 / AC-20 逐次投入 / AC-23 窓分離による CATCHUP 平衡の無欠落維持 / AC-26 総投入深度の実測完全性）、`playback-authority.test.ts`（AC-11 配信権威の排他送出 / AC-12 処分後の静寂）、`audio-player-split-regression.test.ts`（音声 3 層分割の振る舞い回帰ガード）。
- スコープ外（明示的に他コンテキストへ委譲）:
  - 視聴状態 `StreamingState` の遷移定義そのものとセレクタ（`shared/src/state/streaming-fsm` の `transitionStreamingState` / `selectQueueKind`。本書は client 内部の下位状態のみ）。
  - WS 転送・再接続（`client/transport`）、入力注入（`client/input`）、HUD・設定表示（`client/ui`）、メトリクス集計・WS 送信側（`client/observability`、仕様 08）、サーバー側の追っかけ供給窓・Hold 判定（`server/domains/streaming`）。
  - Ogg demux・エンコード（`client/src/media/` に OggParser は存在しない。音声はサーバー側 OggOpus 分割済みの `MediaFrame` を消費）。
- 対応ディレクトリ: `client/src/media/` — 再生制御 facade `playback-controller.ts` と狭い中介契約 `playback-kernel.ts`、スライス `playback-streaming-shell.ts` / `playback-frame-intake.ts` / `playback-sync-step.ts` / `playback-feedback.ts` / `playback-stats.ts`（統計デルタ・FPS 窓台帳 `StatsLedger` を含む）。サブシステム構築工場 `playback-subsystems.ts`（状態非保持の配線のみ）。映像 `video-decoder-pipeline.ts`（barrel: `video-decoder.ts`）/ `video-decoder-state.ts`（排他的ライフサイクル状態機械）/ `avcc-parse.ts` / `canvas-renderer.ts` / `frame-queues.ts` / `epoch-gate.ts` / `pre-decode-policy.ts` / `pre-decode-queue.ts`。音声 `audio-player.ts`（facade）/ `audio-player-state.ts` / `audio-playback-scheduler.ts`（Web Audio 実行シェルと遷移ディスパッチ）/ `audio-pcm-queue.ts`（PCM チャンクキューの純粋境界）/ `audio-decoder-subsystem.ts` / `audio-decoder-state.ts`（排他的デコーダ状態機械）/ `audio-pcm-utils.ts` / `audio-browser-ports.ts` / `audio-player-constants.ts`。同期 `sync-clock.ts`（マスタークロック・strict 1x 計画・PLL）とジッタ・停滞推定 `jitter-stall-estimator.ts`。共通 `ports.ts` / `index.ts`。全可変状態の単一所有は facade に限る（§7 裁定 6・8）。

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| ストリーム世代 ID | `streamEpoch` | 配信リセット等に単調増加する世代。全フレーム・キュー・デコーダ出力の遮断根拠 | `generationId`, `epochId` |
| ストリーミング状態 | `StreamingState`（`STANDBY`/`INTERACTIVE`/`LIVE`/`CATCHUP`/`BUFFER_HOLD`） | 共有の排他的判別ユニオン（facade 内フィールド `playback-controller.ts` L84） | `isLive` 等 bool 群 |
| 同期ポリシー | `SyncPolicy`（`NONE`/`DIRECT_LOW_LATENCY`/`MASTER_CLOCK`）、セレクタ `selectSyncPolicy`（`playback-sync-step.ts` L17-30） | `StreamingState` からの純粋射影 | 「低遅延モード」等の別概念 |
| 音声 backlog 方針 | `AudioBacklogPolicy`（`LIVE_BOUND`/`ACCUMULATE`）、射影 `audioBacklogPolicyFromBufferingMode(ClientBufferingMode)`（`audio-player-state.ts` L24-33） | 映像側 pre-decode 方針と対称の純粋射影。`LOW_LATENCY` のみ過去 backlog を剪定対象、`LOSSLESS`/`NONE` は意図的なタイムシフト蓄積なので剪定しない。sync-step が毎ステップ供給する（`playback-sync-step.ts` L86-90） | 「音声バッファモード」「音声トリム切替」 |
| 音声マスタークロック | `MasterSyncClock` / `MasterClockSnapshot`（`source`: `LOCAL_AUDIO`/`PRIMARY_REF`/`NONE`） | プライマリ音声実再生時刻（セカンダリはプライマリ基準 PTS 追従）を唯一の時刻基準とする単一モデル。`PRIMARY_REF` はセカンダリ権威のみが取り込み、プライマリ権威は自己エコーによる凍結クロック化を防ぐため取り込まない（昇格時は保持中参照を即時破棄、AC-35）。`AudioContext` 非稼働時（`state !== "running"`）は有効マスターとして供給しない（AC-37） | 「映像基準クロック」 |
| strict 1x 予定 | `plannedRenderAtMs` / `plannedPtsUs`（`sync-clock.ts` L66-67） | 前フレーム予定描画時刻 + 実 PTS 差分で進む厳密 1.0x 予定。同一フレーム再評価では予定保持（L167-172）。連鎖は実キュー内容に対するもの限り有効で、予定フレームが非描画経路（eviction/DROP_LATE）で除去されたら無効化（`invalidateRenderPlanUpTo` L251-257、DROP_LATE 側対称 L147-151。仕様 04 §2.3 計画妥当性、AC-24/25） | 「次回描画時刻推定」 |
| PLL マイクロ同期 | `pllDeadzoneMs`(45) / `pllMaxShiftMsPerFrame`(0.75) / `pllLargeMaxShiftMsPerFrame`(2.0)（`sync-clock.ts` L33-37） | デッドバンド外のみ毎フレーム速度微小補正。同一フレーム再評価での再加算スキップ（L182）で非累積 | 「音ズレ補正パッチ」 |
| ライブエッジ再アンカー | `reAnchorThresholdMs`（1,500ms、`sync-clock.ts` L40）、評価アクション `REANCHOR_LIVE`（L11） | 前方大ズレ安全網。LOCAL_AUDIO 基準の 1,500ms 超でのみ返し、予定を破棄して即描画窓へ移す + 音声同時再アンカー（`reanchorToLiveTarget`）を要求する。PRIMARY_REF（セカンダリ）では返さない。`CATCHUP` / `BUFFER_HOLD` では `LiveEdgeReanchorPolicy` ゲートで返さない（AC-34） | 「タイムスタンプ再同期」 |
| ライブエッジ再アンカー方針 | `LiveEdgeReanchorPolicy`（`ALLOW`/`SUPPRESS`）、セレクタ `selectLiveEdgeReanchorPolicy(StreamingState, ClientBufferingContext)`（`playback-sync-step.ts` L41-48） | `ClientBufferingMode` からの対称の純粋射影。`ALLOW`（`LOW_LATENCY` かつ `LIVE`）でのみライブエッジ再アンカー安全網を発火させ、`SUPPRESS` では予定破棄・即描画の代わりに音声マスター基準の `WAIT` で音声追いつきまで待機する。AC-19 の外挿再アンカーは抑止対象外。sync-step が毎ステップ供給する | 「再アンカー切替」「スキップ再同期」 |
| 音声アンダーラン | 遷移イベント `UNDERRUN_DETECTED` → テレメトリ `underrun`（`audio-player-state.ts` L210、`audio-playback-scheduler.ts` L342） | 再生スケジュール gap > 40ms（`underrunGapMs`、`audio-player-constants.ts` L9）のみ発動 | `stall`, glitch |
| アンダーラン復帰 | 遷移イベント `CUSHION_REACHED` → テレメトリ `resume`（`audio-player-state.ts` L169-193） | 80ms 再バッファ（`underrunRebufferMs`、`audio-player-constants.ts` L10）充足での再生再開 | `restart` |
| underrun 復帰剪定 | `pruneBacklogOnRecovery()`（`audio-playback-scheduler.ts` L288。保持量は内部で `recoveryPruneRetainMs` から算出し `audio-pcm-queue.ts` `pruneBacklogKeepingCushion` L108-124 へ委譲）、発火条件セレクタ `recoveryPruneRetainMs` / フラグ `resumedAfterUnderrun`（`audio-player-state.ts` L57, L364） | LIVE_BOUND かつ underrun 由来停止の復帰時のみ、クッション超に滞留した過去 backlog を剪定し再生位置をライブ端近傍へ戻す（保持量 = 再バッファ閾値）。これをしないと音声クロックが音切れ時間分恒久的に遅れ avDrift が単調蓄積する（仕様 04 §2.2、AC-27） | 「stale 一括破棄」（再生中の別経路）、「trim」 |
| stale 一括破棄 | `dropStaleChunks()`（`audio-playback-scheduler.ts` L269-280。境界は `audio-pcm-queue.ts` `dropStaleUpTo` L84-101）→ テレメトリ `stale_drop`（境界定数 `staleDropBehindMs`/`staleResyncLeadMs`、`audio-player-constants.ts` L17-18） | 再生地点 >1.5s 遅れ時のみ、+60ms 地点まで一括再同期 | `trim`, prune |
| 音声先走り保持 | `videoLeadHoldMs`(8,000) / `setVideoProgressPtsUs` / `videoProgressPtsUs` | 映像進行より 8s 超先行する音声はスケジュールしない（`audio-pcm-queue.ts` `collectScheduleCandidates` L146）。`setVideoProgressPtsUs` が前方 PTS へ更新され旧保留境界を超える保留断が存在する場合、新規音声パケット到着を待たず退避キューを再スケジュールし、配送停止下でも保持済み PCM を自己再開させる（AC-36） | 「音声先読み」 |
| 映像バッファリング保留 | `setHoldForVideoBuffering` → 遷移イベント `HOLD_ON`/`HOLD_OFF`/`HOLD_EXPIRED`（`audio-player-state.ts` L124-154） | `JitterState.isBuffering` 起点の音声一時保留。450ms（`stallCushionMaxMs`、`jitter-stall-estimator.ts` L15）で自動解除 | `pause`, buffering |
| デクリックフェード | `needsDeclickFade`（SCHEDULED payload、`audio-player-state.ts` L65）/ `applyDeclickFadeIn`（`audio-pcm-utils.ts` L65、1ms 線形） | SCHEDULED 進入後初回 chunk のみの角取り | 「フェードインフラグ」 |
| 適応ジッタ | `JitterState`（`adaptiveDelayMs` / `stallCushionMs` / `isBuffering`、`jitter-stall-estimator.ts` L21-25。内部状態は停滞検出とバッファリング表示の 2 ラッチを統合した排他的判別ユニオン `JitterStallPhase`（`NORMAL` / `STALL_DETECTED` / `BUFFERING` / `STALL_BUFFERING`）。定数は `JITTER_STALL_CONSTANTS` L5-19 を `SYNC_CLOCK_CONSTANTS`（`sync-clock.ts` L27-45）へスプレッドして単一定義） | 到着間隔・RTT 分散から算出する映像/音声対称の追加遅延 | 「ネットワーク不安定フラグ」 |
| キーフレームゲート | `waitingForKeyframe` / `EpochGateDecision`（`epoch-gate.ts` L9） | 新世代の最初キーフレームまでデルタ破棄 | 「コールドスタート状態」 |
| デコーダ世代 | `gen`（旧 `decoderGen` / `probeGen`） | 非同期デコーダ出力・プローブの世代遮断トークン（映像 `video-decoder-state.ts`、音声 `audio-decoder-state.ts` の単一遷移関数が前進を排他管理） | 「リセット回数」 |
| GOP キー対応表 | `pendingKeyFlags`（`video-decoder-pipeline.ts`、上限 `MAX_PENDING_KEY_FLAGS = 256` で最古エントリを自動掃除） | 入力 PTS→キーフラグ照合（出力の GOP 境界判定専用） | 「キーキャッシュ」 |
| ライブジャンプ | `liveJumpToLatestKeyframe()`（`frame-queues.ts` L182、復号後スロット層）、`PreDecodePacketQueue.liveJump()`（`pre-decode-queue.ts` L142、圧縮層。保持最新キーの `jumpTargetPtsUs` を返し音声同時追従 AC-22 へ渡す） | LIVE 復帰時、蓄積内最新キー以降のみ残す明示 flush（evictedCount 非計上、`live_jump` として破棄計上） | 「全破棄 flush」 |
| デコード前圧縮パケットキュー | `PreDecodePacketQueue`（`pre-decode-queue.ts` L51。純粋方針関数 `pre-decode-policy.ts`） | 圧縮 AVCC パケットのみ保持する一時保持層。CATCHUP 先読み蓄積の唯一の所在（仕様 04 §2.1） | 「圧縮バッファ」「pre-buffer」 |
| 圧縮映像パケット | `EncodedVideoPacket`（`pre-decode-policy.ts` L2-8） | 不変 VO `{ streamEpoch, ptsUs, isKeyframe, payload(AVCC), byteLength }`。復号オブジェクトは構造的に含まれない | 「raw フレーム」「chunk」 |
| 投入方針 VO | `PreDecodePolicy`（`live_bound` / `accumulate`）、`derivePreDecodePolicy(k)`（`pre-decode-queue.ts` L41-60） | クライアントバッファ方針セレクタ `selectClientBufferingMode` からのみ導出する純粋射影（`LOSSLESS` → `accumulate`）。集約は `StreamingState` を読まない。intake と同期ステップが同一関数を使い、遷移直後の古い方針による誤投入を防ぐ | 「再生モード」 |
| 総投入深度 | `calculateVideoFeedDepthLimit(targetFps)`（`shared/src/geometry/watermarks.ts`。総保持幅（総投入深度上限 + `renderSlotMaxFrames`）× フレーム間隔 ≥ `reAnchorThresholdMs` + ジッタマージンの coverage 式。数値の暫定確定手順は仕様 04 §6・docs/plans/005-lossless-jitter-recovery.md） | LIVE 側の pre-decode 滞留 + デコーダ in-flight の一律上限基準。client 側は `VideoDecoderPipeline.getMaxQueueLimit`（`video-decoder-pipeline.ts` L244）経由でのみ読む。in-flight 実測は `getDecodeQueueSize = max(decodeQueueSize, outstandingFeeds)`（L240、AC-26）。上限拡大時も `inFlight` は `planFeeds` の描画スロット満杯抑止で浅く保たれ、深くなるのは圧縮層のみ（仕様 04 §2.1 / AC-32） | 「デコードキュー上限」、サーバー側 `maxQueueFrames` との混同 |
| 蓄積ヘッドルーム | `clientAccumulateHeadroomMs` / `calculateClientAccumulateMaxDepthMs`（`shared/src/geometry/watermarks.ts` L38, L194） | CATCHUP/BUFFER_HOLD の圧縮蓄積破棄窓がサーバー供給窓（実効ウィンドウ）を超える余裕。サポート FPS すべてで GOP 2 本分以上（既定 `4,000 ms`）。供給窓との 0ms 衝突による GOP 間引きの定常発振を解消 | 「拡張バッファ」「追加マージン」 |
| 破棄理由層別 | `DropReason`（`drop_late` / `slot_evict` / `pre_decode` / `direct_latest` / `live_jump`）と `DropBreakdownSnapshot`（`playback-kernel.ts` L31-38） | 単一計上経路 `noteDroppedFrames(count, reason)`（`playback-controller.ts` L132-135。台帳は `StatsLedger`（`playback-stats.ts`）が所有）で総数と層別内訳を同時に保持する理由タグ。`getDropBreakdown()`（`playback-controller.ts` L278）が仕様 08 AC-07 の観測点 | 「ドロップカウンタ」の単一値化 |

## 3. ドメインイベントとコマンド

| 名称 | 種別（command / event） | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `StreamingEvent`（`STREAM_RESET` 等） | command | `client/state` → facade `dispatchStreamingEvent`（実行シェル本体は `playback-streaming-shell.ts` L14。`playback-controller.ts` L197 経由）、配信リセット要求 `resetForNewEpoch`（L69） | `newStreamEpoch` | `StreamingState` | 済（`shared` `transitionStreamingState` のまま。変更禁止） |
| `INTERACTION_TIMEOUT` | event | インタラクションタイマー（`armInteractionTimer` で武装、満了時投入。`playback-streaming-shell.ts` L135-142） | delayMs(4,000) | `StreamingState` | 済（同上） |
| ジェスチャ解禁（`unlockAudioOnGesture` → `unlock()`） | command | UI ポインタ解禁 → facade（`playback-controller.ts` L260）→ `AudioPlayerPipeline.unlock` | — | AudioPlayer | 不可（視聴状態ではなく音声再生の下位状態。共有 FSM は経由しない） |
| ミュート切替（`setAudioEnabled` → `setMuted`） | command | facade（L256）→ `AudioPlayerPipeline.setMuted` | — | AudioPlayer | 不可（出力ゲート射影のまま寿命軸と直交。統合対象外） |
| Opus 設定プローブ結果 | event | `configure()` の非同期プローブ（`audio-decoder-subsystem.ts` L88-167、`probeGen` で世代遮断） | `streamEpoch`, `decoderGen` | AudioPlayer（デコーダ構成サブモデル） | 不可 |
| デコーダエラー | event | デコーダ `onError`（`audio-decoder-subsystem.ts` L136） | `decoderGen` | AudioPlayer（同上） | 不可 |
| PCM chunk 復号完了 | event | `handleDecodedAudioData`（L199）→ `AudioPlaybackScheduler.enqueue`（L77） | PCM chunk（ptsUs/durationUs） | AudioPlayer | 不可 |
| `UNDERRUN_DETECTED` / `SMALL_GAP` | event | スケジュール gap 判定（`audio-playback-scheduler.ts` L188-192。>40ms は underrun、≤40ms はアンカー平行移動） | gapMs, nowCtxTimeSec | AudioPlayerState（単一遷移関数） | 不可（音声下位状態。共有 FSM は経由しない） |
| `CUSHION_REACHED` | event | クッション + 適応遅延充足（L196-215。underrun 由来停止時は復帰剪定を先行実行 L203） | nowCtxTimeSec, firstChunkPtsUs | AudioPlayerState | 不可 |
| `SCHEDULE_TICK` | event | 先読み上限内の候補 chunk 確定（L223-234。仮想カーソルで窓判定） | candidates(ptsUs/durationUs) | AudioPlayerState | 不可 |
| `HOLD_ON` / `HOLD_OFF` / `HOLD_EXPIRED` | command/event | `JitterState.isBuffering` → `setHoldForVideoBuffering`（facade L182）→ `armHold`/`releaseHoldManually`。450ms タイマーは `armHoldReleaseTimer`（`audio-playback-scheduler.ts` L354、発火 L337） | startedAtMs, nowMs | AudioPlayerState | 上位の `BUFFER_HOLD` は済（`StreamingState` 側）。音声保留そのものは共有 FSM 集約不可 |
| `LIVE_JUMP_RESYNC` | event | live-jump flush への音声同時追従（AC-22）: 圧縮層 `liveJump()` の `jumpTargetPtsUs` を受けた `jumpToLive`（L162）と、`REANCHOR_LIVE` 消費後の `reanchorToLiveTarget`（L193） | ジャンプ目標 ptsUs | AudioPlayerState | 不可（音声下位状態。映像側 flush は共有 FSM 効果経由で集約済） |
| `EPOCH_RESET` / `CLOSED` | command | `resetForNewEpoch` / `clear()`（L125）、`dispose()` → `transitionClosed`（L76） | — | AudioPlayerState | 不可（上位経路は `STREAM_RESET` / `RESET_PLAYBACK_PIPELINE` として済） |
| 圧縮パケット投入 | command | intake 入口ゲート（epoch → CONFIG 即時適用 → キーフレームゲート、`playback-frame-intake.ts` L18-36）受理 → `PreDecodePacketQueue.enqueue(packet, policy)`（L43） | `EncodedVideoPacket` + `PreDecodePolicy` | PreDecodePacketQueue | 不可（デコード投入層の下位。共有 FSM は経由しない） |
| デコーダ投入 | effect | 方針 VO に従う `planFeeds(policy)`（`pre-decode-queue.ts` L111）。new packet 受理時と描画スロット消費後の両方から呼ぶ（`playback-sync-step.ts` L80） | パケット先頭順 | 映像デコーダパイプライン | 不可 |
| 圧縮層予算超過破棄 | event | `discardOldestGops`（L132、GOP 単位のみ AC-13）と `decideLiveIntake` の drop / evict_then_enqueue（`pre-decode-policy.ts` L83-105。飽和時は受理ゲート閉鎖） | 超過 GOP 境界 | PreDecodePacketQueue | 不可 |
| live-jump（共有 FSM 効果 `FLUSH_CATCHUP_QUEUE` の実行シェル） | effect | `playback-streaming-shell.ts` L91-107: 圧縮層 `liveJump()` + 描画スロット `clearAndCloseAll()` + 音声 `jumpToLive(jumpTargetPtsUs)`。LIVE キュー種別への遷移時は `liveJumpToLatestKeyframe()` + 以降の GOP を LIVE へ継承（L33-45） | 最新 key `ptsUs` | PreDecodePacketQueue + 復号後スロット + AudioPlayerState | 集約済（FSM のイベント・効果名は無変更、実行対象のみ拡張） |

- 音声ライフサイクルの宣言的副作用（`transitionAudioPlayerState` が返し、薄いシェルだけが実行。`audio-player-state.ts` L98-103）: `RESUME_AUDIO_CONTEXT` / `ARM_HOLD_TIMER` / `CANCEL_HOLD_TIMER` / `EMIT_UNDERRUN(gapMs, bufferedMs)` / `EMIT_RESUME(bufferedMs)` の 5 値のみ。PCM キュー操作・source 生成停止・stale/剪定/再アンカーの破棄は遷移関数の副作用ではなく実行シェル（scheduler）の直接処理であり、判定・遷移・発火条件はすべて純粋遷移関数と純粋セレクタ側にある。
- `executeStreamingEffect` の既存 effects（`FLUSH_CATCHUP_QUEUE`, `RESET_PLAYBACK_PIPELINE`, `ADVANCE_EPOCH_AND_RESET`, `ARM/CANCEL_INTERACTION_TIMER`, `BROADCAST_STATE` 等、`playback-streaming-shell.ts` L89-133。`REQUEST_POWER_HOLD` / `REQUEST_POWER_RESUME` / `ENTER_LIVE_HYSTERESIS` はクライアント側では no-op）は変更しない。

## 4. 集約と不変条件

### 集約: AudioPlayer（実装済み。facade + 3 モジュール。公開 API 不変）

- 構造:
  - `audio-player.ts` — 集約ルート facade。公開メソッド `unlock`/`configure`/`decode`/`setMuted`/`setGain`/`setAdaptiveDelayMs`/`setVideoProgressPtsUs`/`setHoldForVideoBuffering`/`jumpToLive`/`setBacklogPolicy`/`reanchorToLiveTarget`/`getPlaybackPtsUs`/`getBufferedMs`/`getUnderrunCount`/`resetForNewEpoch`/`dispose` のシグネチャは変更禁止。出力ゲート射影（`muted` / `targetGain` / `videoProgressPtsUs`）と AudioContext・gain の所有は本 facade に限る。
  - `audio-player-state.ts` — ライフサイクルの排他的判別ユニオン `AudioPlayerState`、単一純粋遷移関数 `transitionAudioPlayerState(state, event, observed) => { state, effects }`（`assertNever` 完全網羅）、純粋セレクタ。時刻・キュー内容・Port 戻り値などシェルが観測した事実のみをイベントとして受け取る。
  - `audio-playback-scheduler.ts` — アクティブ source・hold タイマー・`AudioBacklogPolicy` の所有スライス。宣言的副作用の実行シェル（バッファ生成・source 起動・telemetry）と、剪定・live-jump・再アンカーの実行シェルに留まり、条件判定を作らない。PCM チャンク配列の境界操作（上限trim・終端切断・カバレッジ判定・stale 破棄 `dropStaleUpTo` L84-101・復帰剪定 `pruneBacklogKeepingCushion` L108-124・スケジュール候補収集 `collectScheduleCandidates`）は純粋モジュール `audio-pcm-queue.ts`（`AudioPcmQueue`。I/O なし）へ委譲する。
  - `audio-decoder-subsystem.ts` / `audio-decoder-state.ts` — デコーダ構成サブモデル（排他的判別ユニオン `AudioDecoderLifecycleState`（`IDLE` / `PROBING` / `CONFIGURED`）と単一純粋遷移関数 `transitionAudioDecoderState`、`assertNever` 完全網羅でプローブ世代・`streamEpoch`・`lastOpusHead` を管理）。
  - `audio-player-constants.ts`（閾値 SSOT）/ `audio-pcm-utils.ts`（`safeCloseAudioData` / `extractStereoPcm` / `applyDeclickFadeIn`）/ `audio-browser-ports.ts`（ブラウザ Port 既定実装）。
- 排他的判別ユニオン（実装形態。§7 裁定 1 の実装確定形）: `CLOSED` ｜ `STOPPED { rebufferThresholdMs, resumedAfterUnderrun?, hold? }` ｜ `SCHEDULED { anchor { ctxTimeSec, ptsUs, lastScheduledEndPtsUs }, nextScheduleCtxTimeSec, needsDeclickFade, hold? }`。`needsDeclickFade` は SCHEDULED 進入時に true 初期化され進入後初回 chunk でのみ消費されるため SCHEDULED payload にのみ置く。hold は単一 payload `{ startedAtMs, timerHandle }` を STOPPED / SCHEDULED 共通で持つ（再生停止中も hold が発動し、hold ゲートがクッション判定より先に効くため、STOPPED 側に保持させなければ振る舞い不変が壊れる）。ミュートは本ユニオンに含めず出力ゲート射影（gain 制御）とし、デコーダ構成は独立サブモデル。
- 純粋セレクタ: `playbackPtsUsFromState`（音声再生 PTS の線形外挿 + `lastScheduledEndPtsUs` 天井 + 枯渇後の idle 条項）、`bufferedMsFromState`（PCM 滞留 + SCHEDULED 予約窓）、`recoveryPruneRetainMs`（underrun 由来停止のみ非 null。剪定発火条件の単一定義）、`audioBacklogPolicyFromBufferingMode`。
- 不変条件（常に真でなければならない制約）:
1. 音声再生速度は常に `playbackRate = 1.0`（`audio-playback-scheduler.ts` L254）。ピッチ変更・タイムストレッチ禁止。
2. アンカー 3 変数は `SCHEDULED` 状態の payload にのみ存在し、`STOPPED`/`CLOSED` では構造上不存在。
3. underrun 判定は gap > 40ms（`underrunGapMs`）のみ。40ms 未満は `SMALL_GAP` でアンカーを gap 分平行移動するだけ（`audio-player-state.ts` L214-230、AC-07/エッジケース 4）。
4. 同一 `streamEpoch` の Opus 設定再送は冪等（facade `configure` L118-120）。無音ギャップを作らない（AC-07）。epoch 前進時はデコーダとスケジューラを同時クリアし旧 PCM・アンカー・`videoProgressPtsUs` を残留させない。
5. 旧 `streamEpoch` / 旧 `decoderGen` の出力は例外なく `close()` 後破棄（`audio-decoder-subsystem.ts` L205、`safeCloseAudioData` `audio-pcm-utils.ts` L7）。
6. 映像進行（`videoProgressPtsUs`）より 8s 超先行する chunk はスケジュールしない（`audio-pcm-queue.ts` L146、AC-14）。最大滞留 45s（`maxBufferedMs`、`audio-player-constants.ts` L13）。
7. stale 破棄は再生地点 >1.5s 遅れの chunk が 1 つでも存在する場合のみ、+60ms まで一括（`audio-playback-scheduler.ts` L269-280 → `audio-pcm-queue.ts` `dropStaleUpTo` L84-101）。1.5s 以内のジッタでは絶対に破棄しない。
8. hold 中は 450ms（`stallCushionMaxMs`）タイムアウトまでスケジュール停止。hold 状態は単一 payload（`startedAtMs` + タイマーハンドル）で保持し、複数フラグへ分解しない（`audio-player-state.ts` L124-154）。
9. `onended` 起点の再スケジュールで自己持続供給し、無音窓を作らない（L257-260、AC-08）。
10. 状態表現に新規の独立 boolean 状態フラグを設けない（AGENTS.md §3.1 No Boolean Soup）。ライフサイクル変更は `transitionAudioPlayerState` へのイベント投入のみ。
11. underrun 復帰剪定: 剪定は `LIVE_BOUND` かつ `STOPPED.resumedAfterUnderrun === true` の復帰でのみ、保持量 = `rebufferThresholdMs` で発火する（`recoveryPruneRetainMs` L364-367 → `pruneBacklogOnRecovery` L288）。剪定対象は映像進行より過去の backlog だけで、未来断片は供給リードとして保持する（`audio-pcm-queue.ts` `pruneBacklogKeepingCushion` L108-124）。これをしないと音声クロックが音切れ時間分恒久的に遅れ avDrift が単調蓄積する（AC-27）。新規開始・hold 解除・live-jump 復帰では剪定しない。
12. ライブエッジ再アンカーの音声同時追従（`reanchorToLiveTarget` L170-196、AC-28）: 前提条件は `LIVE_BOUND` かつ目標まで届く最新断片が存在する場合のみ（バックログ実在ガード）。不成立時は一切変更せず false を返し、呼び出し側は従来どおり即評価へ落ちる。目標を跨ぐ断片は継ぎ目の無音窓回避のため保持し、実行後は `MasterSyncClock.clearLocalAudioClock` で旧再生位置の供給を即時 idle 化する（同一 signedDrift の再現による再アンカー連発を遮断）。`CATCHUP` / `BUFFER_HOLD` では映像側が `LiveEdgeReanchorPolicy` ゲートで `REANCHOR_LIVE` を発火しないため（AC-34）、本メソッドの `LIVE_BOUND` 前提は防御的な多層ゲートとして機能する。
13. live-jump flush への音声同時追従（AC-22）: 圧縮層ジャンプ目標より完全に古い PCM を頭から破棄し、ライフサイクルは 80ms 再バッファで停止する（`jumpToLive` L147-163 → `LIVE_JUMP_RESYNC`、`audio-player-state.ts` L156-167）。旧音声バックログを LIVE へ継承しない。
14. スケジュール枯渇後の idle 判定（AC-15）: 天井 PTS から `audioExtrapolationMaxMs` を超えたら音声クロックは null（idle）を返し、凍結値を有効マスターとして供給し続けない（`playbackPtsUsFromState` L329-341）。
15. `setVideoProgressPtsUs` の前方更新は、旧保留境界（tail PTS > 旧 `videoProgressPtsUs + videoLeadHoldMs`）を超える断片が存在する場合のみ `scheduler.drain()` を駆動する（AC-36）: 新規音声パケット到着や source 完了イベントを待たず退避キューから再スケジュールし、`BUFFER_HOLD` 中の配送停止下でも保持済み PCM の再生と音声マスタークロック供給を自己再開させる。限定は定常時に保留断不存在であり、冗長な drain が underrun 検出の副作用を生じて AC-27 の復帰意味論を毀損するため。後方更新・同一値・null・保留断不存在では駆動しない。
16. `getPlaybackPtsUs()` は `AudioContext.state !== "running"` のとき即 null（idle）を返す（AC-37）: 凍結 `currentTime` に基づく PTS を有効マスターとして供給しない。状態変化時のみ `audio/context_state`（from/to）テレメトリを発火し、`dispose()` では購読を解除する（仕様 08 AC-10）。

### 集約: PreDecodePacketQueue（実装済み。オーナー合意 2026-12-03 D1〜D5）

- 集約ルート: `PreDecodePacketQueue`（`pre-decode-queue.ts` L51）。純粋方針関数・純粋計測は `pre-decode-policy.ts`（`enforceCatchupBudget` / `decideLiveIntake` / `liveJumpKeepIndex` / `firstKeyBoundaryIndex` / `compressedSpanMs` / `compressedByteLength`）。
- 内部メンバー: 順序付き `EncodedVideoPacket` 列、飽和受理ゲート `LiveGateState`、PTS 深度算出（`ptsDepthMs`）と byte 計数は純粋関数経由。
- 入口ゲート（D5、実装済み）: intake の `routeMediaFrame`（`playback-frame-intake.ts` L13）は epoch ゲート評価・CONFIG パケットの即時 `configure` 適用（enqueue しない）・キーフレームゲートのみを担当し、通過した圧縮パケットは視聴状態にかかわらず pre-decode 集約経由でのみデコーダへ供給する。`epochChanged` では既存パイプライン reset と同一経路で閉じる。
- 方針 VO `PreDecodePolicy` は `derivePreDecodePolicy(k)` が `selectClientBufferingMode` からのみ導出する（集約は `StreamingState` を読まない）。intake と同期ステップの両呼び出し側が同一関数を使うことで、遷移直後の古い方針による誤投入を防ぐ。
  - `LOW_LATENCY` / `NONE`（`live_bound`）: pre-decode 滞留 + デコーダ in-flight の総投入深度 ≤ `getMaxQueueLimit(targetFps)`（= shared の `calculateVideoFeedDepthLimit`、SSOT）。
  - `LOSSLESS`（`accumulate`）: 破棄窓 `calculateClientAccumulateMaxDepthMs(targetBufferMs)` と `ringBufferMaxBytes`（48 MiB・実 byte）まで蓄積し、復号後描画スロットの空きへ GOP 境界から順次投入する。
- 不変条件（常に真でなければならない制約）:
1. キューは圧縮 payload のみ保持し、復号オブジェクト（`VideoFrameLike`）は構造的に存在しない（AC-20）。
2. `accumulate` 方針の予算超過破棄は次のキーフレーム境界までの GOP 単位のみ。キーフレーム未着の間は待機し途中破棄は起きない（`enforceCatchupBudget`、AC-13）。`accumulate` 方針は `LOSSLESS`（`CATCHUP` / `BUFFER_HOLD` および `targetBufferMs > 0` のプライマリ `LIVE`）に適用され、`LOW_LATENCY` / `NONE` は live_bound の飽和政策（次項）を用いる。
3. 単一 epoch: 旧 epoch パケットは混入せず、`reset()` で全層を閉じる（AC-02 回帰）。
4. `live_bound` の総投入深度は上限を超えない（AC-21）。`decideLiveIntake` は空きがあれば enqueue、未投入の完全 GOP があれば古いものから捨てて受理（`evict_then_enqueue`、ドロップ計上）、無ければ drop して受理ゲートを閉じ、キーフレーム到達 + 空きが生じるまで全パケットを遮断したうえでそのキーフレームから再開する。閉じたゲートはモード横断で維持する（参照を欠く GOP のデルタ投入によるデコード破綻を防ぐ）。intake 側「delta かつ `decodeQueueSize` ≥ max で即破棄」特別ゲートは廃止済（D3）。
5. live-jump は圧縮層（最新キー以降のみ保持、`liveJump()`）と描画スロットの両層へ適用され、返り値の `jumpTargetPtsUs` を音声層の同時追従（AC-22）が同一目標へ追従する。
6. `PLAYBACK_FEEDBACK.videoBufferedMs` = 復号後スロット PTS 深度 + pre-decode PTS 深度（`playback-feedback.ts` L21-23、AC-20）。サーバー側の追っかけ間隔・BUFFER_HOLD 占有率評価（仕様 03 §2.6）は無変更。
7. デコーダエラー回復（150 ms 再生成・SPS/PPS 再構成）中は圧縮蓄積を保持し、最終キーフレーム境界から再投入する。epoch 変更時はリセット経路で全層を閉じる。
8. **供給窓と破棄窓の厳密分離**: 破棄窓 `calculateClientAccumulateMaxDepthMs` はサーバー供給窓（`CatchupFlowProfile.effectiveWindowMs`、仕様 03 §2.4）より常に厳密に大きい（差 ≥ 2 GOP）。供給・再生ともに 1.0x の平衡状態では蓄積 PTS 深度は実効ウィンドウ直下で収束し破棄窓に到達しないため、予算超過による GOP 破棄は 0 件となる（AC-23）。
9. **投入深度実測の完全性**: 投入ゲートが読む「デコーダ同時投入数」は生成済み・未 delivery の出力フレームを含む実測値でなければならない（AC-26）。`decodeQueueSize` 単独では WebCodecs の出力生成＝キュー除去と delivery タスク実行の窓だけ過小計上され、描画スロット容量超過投入 → 先頭 eviction が供給速度で持続する。`outstandingFeeds`（`video-decoder-pipeline.ts` L106、feed 時インクリメント L232・出力/リセットでデクリメント・ゼロ化）との max で実測する（L240）。
10. 投入計画 `planFeeds` は new packet 受理時と描画スロット消費後の両方から呼ぶ（`playback-sync-step.ts` L80）。新 packet を待たず `BUFFER_HOLD` 中も排水が継続するため、スロット枯渇による再生停止を防ぐ。
11. **LIVE 総保持幅 coverage と inFlight 浅さ**: `live_bound` の総保持幅（総投入深度上限 + `renderSlotMaxFrames`）× フレーム間隔 ≥ `reAnchorThresholdMs` + ジッタマージン（仕様 04 §2.1 / AC-32）。これにより再アンカー閾値以下の前方ドリフト帯域で受理ゲートが閉じず、pre-decode 層の GOP 途中閉鎖ループが発生しない。総投入深度上限を拡大しても WebCodecs デコーダ同時投入数（`inFlight`）は `planFeeds` の描画スロット満杯抑止により従来どおり浅く保たれ、バースト時に深くなるのはデコード前圧縮パケット層のみである。
- 状態変更経路: キューのメソッド（`enqueue` / `planFeeds` / `discardOldestGops` / `liveJump` / `reset`）経由のみ。視聴状態の遷移は共有 FSM の単一遷移関数のまま本集約は方針 VO の入力としてのみ読む。
- 随伴変更（D4、実装済み）: 復号後 `CatchupVideoQueue` はフレーム数上限（shared SSOT `renderSlotMaxFrames = 16`）のみの浅い描画スロット（`frame-queues.ts` L157）。byte/duration 上限管理は本層の二重管理を撤去し圧縮層へ移管済。`LiveVideoQueue` の 16 枠上限と同期ステップ・PLL・strict 1x 給源設計は無変更。

### 集約: PlaybackController（facade + スライス。実装配置は §7 裁定 6・8 と一致）

- 集約ルート: `PlaybackController`（`PlaybackControllerPort` 実装、`ports.ts` L171。公開 API 変更禁止）。全可変フィールド・3 タイマー・サブシステム所有は facade がインスタンス単位で単一所有し、スライス（`playback-streaming-shell.ts` / `playback-frame-intake.ts` / `playback-sync-step.ts` / `playback-feedback.ts` / `playback-stats.ts`）は状態レス関数として狭い中介契約 `PlaybackRuntimeKernel`（`playback-kernel.ts` L40-83）経由でのみ触れる。サブシステム（映像デコーダ・pre-decode・音声プレイヤー）の構築配線のみを状態非保持の工場 `playback-subsystems.ts` が担い、生成された参照の所有は facade の kernel 実装に限る。統計スナップショット組み立て（`buildStatsSnapshot`）、FPS ウィンドウ剪定、描画・フィードバック統計台帳（`StatsLedger`）は純粋関数と状態カプセルとして `playback-stats.ts` に置いたうえで観測点を明確化する（仕様 08 AC-01）。
- 破棄計上の単一経路: `noteDroppedFrames(count, reason)` を facade が所有する統計台帳 `StatsLedger` の `dropBreakdown: Record<DropReason, number>` へ集約し（呼び出しは `playback-controller.ts` L132-135、台帳は `playback-stats.ts`）、総数 delta と層別内訳（`DropBreakdownSnapshot`）を同時に維持する。各層の計上箇所 — `drop_late`（`playback-sync-step.ts` L165）、`slot_evict`（`playback-frame-intake.ts` L102）、`pre_decode`（L51）、`direct_latest`（`playback-sync-step.ts` L96）、`live_jump`（`playback-streaming-shell.ts` L37/L96/L101）。`getDropBreakdown()` は仕様 08 AC-07 の観測点で、`av_drift` テレメトリの付帯診断 `drops` にも同一内訳を載せる（AC-08）。
- 不変条件:
1. `StreamingState` の遷移は `dispatchStreamingEvent` → `transitionStreamingState` の 1 経路のみ（`playback-streaming-shell.ts` L14-27）。QUEUE_KIND 分岐（同 L20/L29、`playback-frame-intake.ts` L15、`playback-feedback.ts` L9）は `selectQueueKind` セレクタ限定。
2. 映像フレームは取得後全経路 100% `close()`: 描画時 `Canvas2DRenderer.renderFrame` finally（`canvas-renderer.ts` L30-36）、キュー退避・全消去（`frame-queues.ts` の `evictHead` / `dropOlderThan` / `clearAndCloseAll`）、旧世代出力（`video-decoder-pipeline.ts`）、ゲート拒否・epoch 不一致除去（`playback-frame-intake.ts` L84-88、`playback-sync-step.ts` L32-38）。GPU リーク 0（AC-01）。
3. canvas context は `getContext("2d", { alpha: false, desynchronized: true })` のみ（`canvas-renderer.ts` L15）。`<video>` はソース・生成物に 0 件。
4. 同期目的で破棄した映像フレームは例外なく `noteDroppedFrames` へ `DropReason` 付き計上（上記 5 経路。AC-04/仕様 08 AC-07）。
5. `PLAYBACK_FEEDBACK` は `ACTIVE` かつ `PRIMARY` 権威かつキュー種別 `NONE` 以外のときのみ（`playback-feedback.ts` L9-11 の純粋セレクタ 1 経路。セカンダリからの送信・リセット要求禁止、仕様 02/04 AC-11/AC-12）。
6. 描画予定は `syncClock.evaluateVideoFrame`（`sync-clock.ts` L135-232）の単一評価のみ。閾値特例パッチの新設禁止。同一フレーム再評価で `plannedRenderAtMs` を保持し PLL シフトを累積させない（L167-182、AC-10）。予定フレームが非描画経路で除去された場合は計画連鎖を終端する — eviction 側は `invalidateRenderPlanUpTo`（L251-257、`playback-frame-intake.ts` L100-105）、DROP_LATE 側は評価内で対称に無効化（`sync-clock.ts` L147-151）。マスタクロック導出へ戻す（計画妥当性、AC-24/AC-25）。
7. 音声クロック参照は `getPlaybackPtsUs()` → `updateLocalAudioClock()` の受け渡し 1 経路のみ（`playback-sync-step.ts` L49-52）。`REANCHOR_LIVE` を実行した直後は `clearLocalAudioClock()` で旧再生位置の供給を即時 idle 化し、同一 signedDrift の再現で再アンカーが連発しない（L180-188、AC-28）。
8. 描画間隔は実 PTS 差分（strict 1x、`immediateRenderWindowMs` 2ms、`minRenderIntervalMs` 8ms、AC-06）。
9. 音声 backlog 方針・pre-decode 方針・ライブエッジ再アンカー方針（`LiveEdgeReanchorPolicy`、AC-34）のいずれも `ClientBufferingMode` 単一正典（`selectClientBufferingMode`）の純粋射影のみが供給源で、実行シェル側に視聴状態条件分岐を作らない。
10. **タイムシフト移行時のパイプライン再初期化**: `LIVE` 中に `STREAM_STATE CATCHUP`（`resumeCatchup` 付き `SESSION_ACTIVATED`）を受信した場合は同一 `streamEpoch` のまま `CATCHUP` へ遷移し `RESET_PLAYBACK_PIPELINE` を実行する（圧縮蓄積・復号後スロット・音声スケジュール・同期クロックの全消去により、保持分とサーバー側リング再配送分の重複配送を構造的に遮断する。仕様 04 §2.3 / 仕様 03 AC-25）。
11. **`PRIMARY_REF` の取り込みはセカンダリ権威限定**: `updatePrimarySyncRef` は `hasPrimaryAuthority()` で早期 return する単一経路のみ（プライマリ自己の `PLAYBACK_FEEDBACK` がサーバー `PONG` へ折り返されても自己エコーで取り込まない。凍結クロック化による無限 WAIT を遮断、仕様 04 AC-35）。`setPrimaryAuthority(true)`（昇格）では `clearSecondaryPrimaryRef()` で保持中参照を即時破棄する。
- 状態変更経路: シェルのイベント投入のみ。スライスは状態変更 API を公開しない。

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `QueuedVideoFrame`（frame-queues.ts L4-10） | `streamEpoch`, `ptsUs`, `isKeyframe`, `frame`, `receivedAtMs` | readonly レコード。世代+PTS で一意識別 |
| `EpochGateDecision`（epoch-gate.ts L9-13） | `accept`, `epochChanged`, `waitingForKeyframe` | readonly。純粋評価結果 |
| `FrameSyncEvaluation`（sync-clock.ts L17-21）、`FrameSyncAction`（L11: `RENDER_NOW`/`REANCHOR_LIVE`/`WAIT`/`DROP_LATE`） | `action`, `waitMs`, `signedDriftMs` | readonly。符号付き真のドリフトを隠蔽しない（AC-05）。`REANCHOR_LIVE` は LOCAL_AUDIO 基準の大ズレのみ |
| `LiveEdgeReanchorPolicy`（sync-clock.ts L15） | `ALLOW` / `SUPPRESS` | `selectLiveEdgeReanchorPolicy(StreamingState, ClientBufferingContext)` による純粋射影 VO（`assertNever` 網羅）。`MasterSyncClock` は状態を保持しない（AC-34） |
| `JitterState`（jitter-stall-estimator.ts L21-25） | `adaptiveDelayMs`, `stallCushionMs`, `isBuffering` | readonly 射影 |
| `MasterClockSnapshot`（ports.ts L22-27） | `audioPlaybackPtsUs`, `source`, `valid` | readonly。外挿窓判定込み |
| `PlaybackStatsSnapshot`（ports.ts L9-20） | `renderedFps` 等 10 項目 | readonly delta（取得でゼロクリアは集約側の観測仕様） |
| `QueueBufferMetrics`（frame-queues.ts L12-16） | `count`, `bufferedMs`, `estimatedBytes` | readonly 集計 |
| `ParsedAvccConfig`（avcc-parse.ts L3-5） | `codec`, `description` | AVCC 単一仕様の解析結果 |
| `QueuedPcmChunk`（audio-pcm-queue.ts L7-12。scheduler からは re-export 経由で同一 import 経路を維持） | `ptsUs`, `durationUs`, `left`, `right` | PCM チャンク不変 |
| `EncodedVideoPacket`（pre-decode-policy.ts L2-8） | `streamEpoch`, `ptsUs`, `isKeyframe`, `payload(AVCC)`, `byteLength` | 不変 VO。復号オブジェクトは構造的に含まれない |
| `PreDecodePolicy` / `LiveGateState` / `CatchupBudget`（pre-decode-queue.ts L29-31、pre-decode-policy.ts L10-20） | 投入方針・受理ゲート・予算 | 視聴状態セレクタからの純粋射影。集約は視聴状態を保持しない |
| `AudioPlayerState` / `AudioPlayerEvent` / `AudioPlayerEffect`（audio-player-state.ts L51-108） | ライフサイクル判別ユニオンと投入イベント・宣言的副作用 | 排他的判別ユニオン。不正組合せを型で表現不能にする（§4 集約 AudioPlayer） |
| `VideoDecoderLifecycleState` / `VideoDecoderLifecycleEvent`（`video-decoder-state.ts`） | `UNCONFIGURED` / `PROBING` / `CONFIGURED` / `RECOVERING` / `DISPOSED` と `epoch`/`gen`/`resetSequence`/`lastConfigBytes` | 排他的判別ユニオン + 単一遷移関数 `transitionVideoDecoderState`（`assertNever` 網羅）。`DISPOSED` は終端不変、`gen` 不一致の非同期完了/エラーは無視 |
| `AudioDecoderLifecycleState` / `AudioDecoderLifecycleEvent`（`audio-decoder-state.ts`） | `IDLE` / `PROBING` / `CONFIGURED` と `epoch`/`gen`/`lastOpusHead` | 排他的判別ユニオン + 単一遷移関数 `transitionAudioDecoderState`（`assertNever` 網羅）。`gen` 一致プローブのみ受理、`RESET(rebaseline)` で `lastOpusHead` クリア |
| `AudioBacklogPolicy`（audio-player-state.ts L22） | `LIVE_BOUND` / `ACCUMULATE` | `ClientBufferingMode` からの純粋射影 VO |
| `DropReason` / `DropBreakdownSnapshot`（playback-kernel.ts L31-38） | 5 値の理由タグと readonly 計数表 | 単一計上経路でのみ増える。層別内訳の観測可能性（仕様 08 AC-07） |

### デコーダ ライフサイクル状態遷移表（Plan 007 Phase D-2）

- **`VideoDecoderLifecycleState`**（`video-decoder-state.ts`、`transitionVideoDecoderState`）:

| 現在状態 | 入力イベント | 次状態 | 不変条件 |
| :--- | :--- | :--- | :--- |
| `DISPOSED` 以外 | `BEGIN_PROBE(configBytes)` | `PROBING` | `gen + 1`、`lastConfigBytes` 更新 |
| `PROBING` | `PROBE_SUCCEEDED(probeGen)` | `CONFIGURED` | `probeGen === state.gen` のみ受理（旧世代は no-op） |
| `PROBING` | `PROBE_FAILED(probeGen)` | `UNCONFIGURED` | `probeGen === state.gen` のみ受理 |
| `DISPOSED` 以外 | `DECODER_ERROR(errorGen)` | `RECOVERING` | `errorGen === state.gen` のみ受理し `gen + 1` |
| `DISPOSED` 以外 | `RESET(newStreamEpoch, rebaseline?)` | `UNCONFIGURED` | `gen + 1`・`resetSequence + 1`、epoch 前進または `rebaseline` 時のみ `lastConfigBytes = null` |
| `DISPOSED` 以外 | `DISPOSE` | `DISPOSED` | 終端状態（以後の全イベントは no-op） |

- **`AudioDecoderLifecycleState`**（`audio-decoder-state.ts`、`transitionAudioDecoderState`）:

| 現在状態 | 入力イベント | 次状態 | 不変条件 |
| :--- | :--- | :--- | :--- |
| 全状態 | `BEGIN_PROBE(opusHead)` | `PROBING` | `gen + 1`、`lastOpusHead` 更新 |
| `PROBING` | `PROBE_SUCCEEDED(probeGen)` | `CONFIGURED` | `probeGen === state.gen` のみ受理（旧世代は no-op） |
| `PROBING` | `PROBE_FAILED(probeGen)` | `IDLE` | `probeGen === state.gen` のみ受理 |
| 全状態 | `DECODER_ERROR(errorGen)` | `IDLE` | `errorGen === state.gen` のみ受理（`lastOpusHead` は再構成用に保持） |
| 全状態 | `RESET(newStreamEpoch, rebaseline?)` | `IDLE` | `gen + 1`、`rebaseline` 時のみ `lastOpusHead = null` |

- 他コンテキストへ公開する DTO / イベント / Port（`shared/` の型または `architecture.md` §2.3 の契約に限定）:
  - `PlaybackControllerPort`（`ports.ts` L171）— `client/state` のみ経由で呼ぶ制御面。
  - `PlaybackObserverPort`（L159）— 観測事象を observability へ橋渡しする狭い Port（仕様 08 §2.1）。
  - ブラウザ境界 Port fake 面: `VideoDecoderFactory` / `AudioDecoderFactory` / `AudioContextFactory` / `ClientClock` — テストでの唯一の注入境界。
  - `client/ui` へは直接公開なし（`client/state` 制御面経由のみ、architecture.md §2.1 依存マトリクス）。

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約（Port 名 / DTO / イベント） | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| `client/transport` | 消費 | `ClientClock` / `ClientTimerHandle`（`playback-kernel.ts` L2 import）、`WsTransportPort.sendBinary`（`playback-feedback.ts` 経由） | §2.3 に client 用 Port 行なし（§2.1 依存マトリクス「`client/media` … `transport` Port」行が根拠） |
| `shared/src/state`・protocol・geometry | 消費 | `StreamingState` / `StreamingEvent` / `StreamingEffect`、`transitionStreamingState`、`selectQueueKind`、`selectClientBufferingMode`、`MediaFrame`、`VIDEO_FLAG`/`AUDIO_FLAG`、`STREAM_BOUNDS`、`CATCHUP_FLOW_CONSTANTS`（`ringBufferMaxBytes` / `renderSlotMaxFrames` / `clientAccumulateHeadroomMs`）、`calculateClientAccumulateMaxDepthMs`、`calculateVideoFeedDepthLimit`、`calculateEffectiveVideoBufferedMs` | §2.3 表外（§2.2 規則 3・7 が根拠） |
| `client/state` | 提供 | `PlaybackControllerPort` 全メソッド、`onStateChange(streamingState)` コールバック（共有 FSM 効果 `BROADCAST_STATE` の実行、`playback-streaming-shell.ts` L126-127） | §2.1「`client/state` は media 制御面のみ」 |
| `client/observability`（app 結線） | 提供 | `PlaybackObserverPort.emitTelemetry("audio", underrun\|resume\|stale_drop)`（`audio-playback-scheduler.ts` の副作用実行と stale/剪定/再アンカー経路）と `recordThrottledSync("av_drift"\|"video_long_wait")`（`playback-sync-step.ts` L147-175。`av_drift` には `action`/`streamingKind`/`slotCount`/`preDecodeCount`/`decodeQueueSize`/`plannedLeadMs`/`drops` の付帯診断を載せる、仕様 08 AC-08）。破棄内訳は `getDropBreakdown()`（仕様 08 AC-07） | §2.1 行 + 仕様 08 §2.1/§2.2 |
| サーバー配信系（間接・データ面のみ） | 消費/送出 | AVCC 単一入力（旧 Annex-B フォールバックなし、epoch-gate.ts L66）、Opus 設定再送冪等、`PrimarySyncMetadata`（セカンダリ、sync-clock.ts L88-95）、`encodeClientControlFrame` の `PLAYBACK_FEEDBACK` | 仕様 02 §2.4 / 03 / 04 §2.1 |

## 7. 確定済み裁定（旧・未決事項。オーナー合意 2026-11-29）

1. **AudioPlayer 状態ユニオンの粒度**: 2 層分離を採る。ライフサイクルは排他的判別ユニオン（`CLOSED` / `STOPPED { rebufferThresholdMs, resumedAfterUnderrun?, hold? }` / `SCHEDULED { anchor, nextScheduleCtxTimeSec, needsDeclickFade, hold? }`）で保持し、デコーダ構成（`configured` + `decoderGen` + `decoder.state`）は独立サブモデル、ミュートは出力可否のゲート射影として寿命と直交させる。直交組合せを単一ユニオンに押し込めてイベント順序を強制しない。ゲート射影は純粋セレクタのみで読み書きし、独立 boolean 状態フラグの新設は引き続き禁止（AGENTS.md §3.1）。`needsDeclickFade` は SCHEDULED 進入時のみ消費されるため SCHEDULED payload に置き、hold は再生停止中も発動するため STOPPED / SCHEDULED 共通 payload とする（振る舞い不変の実装確定形）。
2. **音声クロックの所有権境界**: 現状維持。アンカー 3 変数は `AudioPlayerState` の `SCHEDULED` payload として scheduler スライスが保持し、1.5s 外挿窓 / 10s アンカー破棄（`sync-clock.ts`）の評価は `MasterSyncClock` 側が受け取り値に対して行う現行の受け渡し経路（`updateLocalAudioClock`）を維持する。振る舞い不変制約（AC-04 詳細 describe 含む）を壊さない最小変更の側を選ぶ。
3. **PlaybackController スライスの置き方**: 同期ステップスライス / フィードバックスライス / 統計スライスの 3 本を `client/src/media/` 同ディレクトリ内モジュールへ移設し、`PlaybackController` は単一入口（既存 `playback-avsync.test.ts` 全 describe の結線不変）として残す。移設モジュールは private 結線限定で公開 API を増やさない。

### Phase 7G 追加裁定（playback-controller.ts 分割 + 権威ユニオン統合。オーナー合意 2026-11-30、Plan-First 承認）

4. **トラック判定**: 構造分割（facade + sync-step / feedback の 2 本）に裁定 5 のユニオン統合を含むため、本 PR は純機械分割ではなく「振る舞い不変の例外」とする。外部観測挙動は同一に保つが、新規型・純粋セレクタと新規 AC テスト（仕様 04 AC-11 / AC-12）を伴うため、DoD のテスト件数一致は適用せず、PR 本文に AC↔テスト対応表を記載して追跡する。共有 FSM `StreamingState` と `transitionStreamingState` は不変。
5. **`ControllerLifecycle` ユニオン統合（P7-2 実行）**: 独立 boolean 2 個（`isPrimaryAuthority` / `disposed`）を廃し、域内 private の排他的判別ユニオン `{ kind: "ACTIVE"; authority: "PRIMARY" | "SECONDARY" } | { kind: "DISPOSED" }` へ統合する。全処ガードは `kind === "DISPOSED"` 判定へ集約し、配信リセット要求と `PLAYBACK_FEEDBACK` の権威判定は純粋セレクタ（`ACTIVE` かつ `PRIMARY` でのみ true）1 経路のみが担う。`setPrimaryAuthority` は `DISPOSED` 状態で何もしない（AC-12）。`audioEnabled` は出力ゲート射影のまま寿命軸と直交なので統合対象外（裁定 1 のミュート扱いと同様）。
6. **スライス配置の更新（裁定 3 の置換）**: 実装は facade + `playback-kernel.ts`（狭い中介契約）+ `playback-sync-step.ts`（`runSyncStep` / `stepDirectLowLatency` / `stepMasterClockSync` / `renderQueuedFrame`）+ `playback-feedback.ts`（`sendFeedbackIfDue` と feedback タイマーのスケジュールロジック）の構成とする。統計系（FPS ウィンドウ剪定と統計スナップショット構築の純関数）は観測点の所在を明確化するため facade に残す（裁定 3 の統計スライス本は取り下げ）。全可変フィールド・3 タイマー・サブシステム所有は facade がインスタンス単位で単一所有し、スライスは状態レス関数として kernel 経由でのみ触れる。`selectSyncPolicy` / `SyncPolicy` は sync-step モジュールへ移設し、元経路から re-export して barrel・`client/state` の import 経路を不変とする。
7. **DoD**: biome 整形後 facade ≤400 行・全ファイル ≤450 行。既存テストは無変更で PASS（件数ベースライン 30 files / 197 tests に新規ファイルの分だけ増加し、増加分は AC-11 / AC-12 の describe のみ）。リテラル multiset 突合はユニオン統合に伴う型・セレクタ名の追加のみ許容し、その他（閾値・文字列）は差分ゼロ。await 段数不変（同期経路は全て同期呼び出し、`unlockAudioOnGesture` の async は現状同一）。車載不変条件（`<video>` ゼロ・`desynchronized`・100% `close()`）は guardrail と AC-01 テストで担保。

### Phase 7G-B 追加裁定（facade DoD 達成のためのスライス追加抽出。オーナー合意 2026-11-30、裁定 6 の改訂）

8. **初回 4 単位分割では facade ≤400 を達成できないため、同一実装 PR 内でスライス 3 本を追加する**: 4 単位構成（裁定 6）の実測で facade が 594 行となり DoD（≤400・全ファイル ≤450）を超過した。これを構造的に解消するため、`playback-frame-intake.ts`（メディアフレーム投入ルーティングとデコード済みフレームのキュー投入）、`playback-streaming-shell.ts`（視聴状態 FSM の実行シェル: `dispatchStreamingEvent` 本体・効果実行・配信リセット要求バリデーション・インタラクションタイマー）、`playback-stats.ts`（FPS ウィンドウ剪定と統計スナップショット構築の純関数）を抽出する。全可変状態・3 タイマー・サブシステムの単一所有は facade のまま（統計フィールドも facade 所有とし、stats は kernel 経由の読み取りのみ）。ドロップフレーム計上は kernel の `noteDroppedFrames(count, reason)` 1 経路へ集約する。裁定 3・6 のスライス本数の記述は本書により改訂される。公開契約は無変更（barrel は facade の re-export 経由のみ）。

### P0-4 デコード前圧縮パケットキュー裁定（オーナー合意 2026-12-03、Plan 003・D1〜D5）

9. **スコープ（D1）**: 映像のみ。音声は仕様 04 §2.2 のジッタバッファ（圧縮 Opus・初期 160 ms・最大滞留 45 s）がデコード前圧縮保持の役割を既に担っており、対称実装は SSOT 違反として行わない。
10. **LIVE 上限の数値化（D2）**: pre-decode 滞留 + デコーダ in-flight 実測（`max(decodeQueueSize, outstandingFeeds)`）の総投入深度で一律上限とし、既存 maxQueueLimit 予算（30fps=14、60fps は `[14,24]` クランプ）を移管・統合して `shared/src/geometry/watermarks.ts` の単一正典とする。独立した小上限の新設はしない。
11. **既存のデコード飽和ドロップ（D3）**: intake 側「delta かつ `decodeQueueSize` ≥ max で即破棄」特別ゲートは削除し、圧縮層の GOP 安全バックプレッシャへ統合する（症状パッチの廃止）。
12. **復号後 `CatchupVideoQueue` の行方（D4）**: 構造は残し浅い描画スロットへ縮小する。byte/duration 上限管理は pre-decode 層へ移管し二重管理を撤去する。描画スケジュールの給源が復号フレームであることは変わらない。
13. **epoch/CONFIG 評価の配置（D5）**: pre-decode 入口で epoch ゲート → CONFIG 即時適用 → キーフレームゲートへ一元化する。intake にゲートを残した後段に pre-decode を置く設計は採らない。

### P5-D1 供給平衡是正裁定（Plan 004 案 (a-1)。確定・実装済み。正典は仕様 03 §2.4 / AC-22）

14. **窓分離（案 a-1 ①）**: accumulate 方針の `maxDepthMs = targetBufferMs` 直書きを廃し、`calculateClientAccumulateMaxDepthMs`（= 目標バッファ深度 + `clientAccumulateHeadroomMs` 固定 `4,000 ms`。サポート FPS すべてで GOP 2 本分以上）を参照する。ヘッドルームはゲート開閉の GOP 粒度・バースト（16 枚/tick）・フィードバック遅延による超過入りの吸収のみを担い、目標深度そのものは不変。サーバー供給側（`catchup-pacer.ts` / `slice-join-catchup.ts`）は変更しない。
15. **CATCHUP 完了意味論（案 a-1 ②）**: `B > targetBufferMs` の平衡は無欠落タイムシフト継続とし、ライブ端復帰は明示操作のみ。`B ≤ targetBufferMs` は `CATCHUP_DRAINED` 自動遷移 + live-jump flush（音声同時追従は AC-22 機構、evictedCount 非計上、スキップ ≤ B+1 GOP）で自動復帰する。AGY 追加提案⑤（同一 epoch `LIVE` 通知を `CATCHUP_DRAINED` へマッピングし FLUSH を削除）は不採用: 効果なしの場合、backlog が LIVE 側総投入深度上限（14 枚）収束の GOP 間引き（ドロップ計上）で消化され欠落が増える。現行 `SESSION_ACTIVATED` マッピングを維持し意味論のみ仕様へ明文化する。
16. **却下案**: (a-2) 無操作での強制 LIVE 復帰は `B − targetBufferMs` 分の強制スキップを伴い仕様 03 AC-03 / AC-17 の 25〜30 秒無欠落保護と衝突。(b) サーバー realtime レート切替検出による自己復帰は、保存則下でその信号が存在せず検出不能。(c) `targetBufferMs` を下げる帯域適応は 0ms 衝突と保存則を解消せず AC-17 保証を壊す。詳細は docs/plans/004-catchup-equilibrium.md §2.3。

### 無欠落タイムシフト継続裁定（Plan 005。オーナー合意 2026-12-06）

17. **LIVE 総保持幅 coverage（D-1 選択肢 3-A）**: `calculateVideoFeedDepthLimit(targetFps)` の式を総保持幅（総投入深度上限 + `renderSlotMaxFrames`）× フレーム間隔 ≥ `reAnchorThresholdMs` + ジッタマージンとなる coverage 式へ拡大する。これにより再アンカー閾値以下の前方ドリフト帯域で受理ゲート閉鎖（GOP 途中閉鎖ループ）が発生しない（仕様 04 §2.1 / AC-32）。マージンの暫定値は docs/plans/005-lossless-jitter-recovery.md の境界値計算＋決定論的シミュレーションで確定し、仕様 04 §6 に暫定記録する。定常到着では保持幅は浅いままであり AC-03 の「通常 LIVE 視聴中の VOD 型大量滞留なし」と矛盾しない。`inFlight` の浅さは `planFeeds` の描画スロット満杯抑止（不変条件 11）により無変更で担保する。
18. **タイムシフト移行のパイプライン再初期化（D-4）**: `LIVE` + `SESSION_ACTIVATED`（`resumeCatchup` 付き）→ `CATCHUP` 遷移に `RESET_PLAYBACK_PIPELINE` 効果を付与する（PlaybackController 不変条件 10）。サーバー側の移行順序・ヒステリシスリセットは streaming コンテキストの責務（docs/domain/streaming.md 不変条件 13）であり、本書のクライアント側は同一 epoch の全層消去のみで再生位置をジャンプさせない。
19. **裁定 15 の改訂**: `B ≤ targetBufferMs` 時の `CATCHUP_DRAINED` 自動遷移 + live-jump flush 意味論は廃止し、`CATCHUP` 維持・非破棄・連続再生へ改訂する（仕様 03 §2.4 / AC-23）。`CATCHUP_DRAINED` は `targetBufferMs === 0` 専用に意味縮小する（仕様 03 AC-24）。AGY 追加提案⑤の反論理由（LIVE 側 14 枚収束の GOP 間引きで欠落増）は、移行先が LIVE ではなく CATCHUP（accumulate 方針・破棄窓 = 目標 + 4,000 ms）である新モデルでは該当しない。

### クライアントバッファ方針対称化裁定（Plan 006。オーナー合意 2026-12-06）

20. **`selectClientBufferingMode` 単一正典（3 射影完全対称化）**: デコード前投入方針・ライブエッジ再アンカー方針・音声バックログ方針を、単一ストリーミング状態＋文脈（プライマリ権威・`targetBufferMs`）からの純粋セレクタ `ClientBufferingMode`（`NONE` / `LOW_LATENCY` / `LOSSLESS`）へ一括導出する。`LIVE` かつプライマリ権威かつ `targetBufferMs > 0` は `LOSSLESS`（pre-decode accumulate＝破棄窓 `calculateClientAccumulateMaxDepthMs` まで・再アンカー `SUPPRESS`・音声 `ACCUMULATE`）となり、バースト流入時の一時的な深度差による GOP 破棄・`REANCHOR_LIVE`・`underrun_recovery_prune` いずれも発火しない（Phase 0 実測の症状 2 メカニズム鎖の遮断。仕様 04 §2.1〜§2.3 / AC-38・AC-39）。`INTERACTIVE`・`SECONDARY_STREAMING`・`targetBufferMs === 0` の低遅延 3 条件は `LOW_LATENCY`（`live_bound`・`LIVE` 時は再アンカー `ALLOW` / `INTERACTIVE` 時は `SUPPRESS`・音声 `LIVE_BOUND`）で従来どおり。旧 `audioBacklogPolicyFromQueueKind` は新関数へ置換して同時削除する。
21. **映像ローカルバッファ統計の単一正典化**: `getStatsSnapshot().localVideoBufferedMs` の描画スロットのみ計上（pre-decode 深度除外）を廃止し、`PLAYBACK_FEEDBACK.videoBufferedMs` と同一の `calculateEffectiveVideoBufferedMs`（デコード後スロット PTS 深度 + デコード前圧縮 PTS 深度の非負クランプ合算）へ統一する。HUD `BUF L:` 表示・ローカル生存判定・RTT ゼロキュー判定は同一値を使う（Phase 0 実測の根本原因 B: HUD が実圧縮深度を見えない乖離の是正。仕様 04 AC-40）。
22. **シームレス移行（案 A）の却下**: 移行由来と再接続由来の同一 `streamEpoch` `CATCHUP` を区別するプロトコル discriminator とサーバー二系統移行パスの二重化を要し、デコーダエラー回復窓で脆弱なため不採用。案 B（既存 `RESET_PLAYBACK_PIPELINE` + `CONFIG` 再送 + ring 再シーディング単一経路の trigger 追加のみ）を採用する（docs/domain/streaming.md 裁定 11〜14、docs/plans/006 §2・§5）。
