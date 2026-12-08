# Plan 006: トンネル認識型無欠落バッファリング（エンドツーエンド遅延検知による LIVE → CATCHUP 移行とクライアント側無欠落保持）

> 作成日: 2026-12-06 JST
> 対象: `shared/`・`server/domains/streaming`・`client/media` 跨ぎ（フル DDD トラック、AGENTS.md §6.1）
> 先行仕様: 本書と同一 PR で specs 03/04/08・docs/domain 2 件・architecture §3.5 を同時更新
> 検証: Phase 0 再現実測（2026-12-06・検証コンテナ・lab ハーネス `stall_burst`）と AGY 設計相談（裁定は §2）

---

## 1. 目的と根本原因（Phase 0 実測・file:line 根拠）

PR #207 系譜反映後の実機検証で残存する 2 症状の根本原因を、WS 非切断の決定論的再現（ローカル HTTPS/WS プロキシでサーバー→クライアント方向チャンクのみを `durMs` 滞留させ一括フラッシュ = Cloudflare Tunnel / `SO_SNDBUF` 越しの通信途絶の再現）により確定した。

### 1.1 根本原因 A: `ws.bufferedAmount` 単独トリガーではトンネル／カーネルバッファ越しの実滞留を検知できない

- 現行の `LIVE → CATCHUP` 移行トリガーはソケット送信残量の高水位超過の 1 経路のみ（`server/src/domains/streaming/slice-ingest.ts:84-104`・`SocketLiveHysteresis.evaluatePacket(getBufferedAmount())`）。
- Node サーバーはローカル ギガビットで `cloudflared` へ書き込めるため、外部回線が 5〜10 秒詰まっても実滞留はトンネル／QUIC・OS カーネルバッファに溜まり `ws.bufferedAmount` はほぼ 0 のまま。
- **Phase 0 実測**: 8 秒滞留（1.15 MB をプロキシバッファ、サーバー側 `ws.bufferedAmount` ≈ 0）で health probe 74 サンプル全 `LIVE`・`streamEpoch` 不変・`SOCKET_CONGESTED` 0 件・CATCHUP 遷移 0 件。未消費占有率ピーク 0.38（BUFFER_HOLD 閾値 0.85 未達）。

### 1.2 症状 2 のメカニズム: 映像 GOP 破棄 → `REANCHOR_LIVE` 連座の再生位置ジャンプ

1. 途絶中もサーバーは `LIVE` のままトンネルへ流し続ける（原因 A）。
2. 回復時に 5〜10 秒分の映像＋音声が一括バースト流入する。
3. 内部状態が `LIVE`（`selectLiveEdgeReanchorPolicy = ALLOW`、`client/src/media/playback-sync-step.ts:35-47`）のまま受信し、音声（上限 45 秒）は全量保持、映像 pre-decode は `live_bound` 総投入深度上限（`calculateVideoFeedDepthLimit(targetFps)`・30fps で 91 枚）を超過して `evict_then_enqueue` が最古 GOP を破棄する（`client/src/media/pre-decode-queue.ts:82-108`）。
4. 映像 head が音声マスタークロックを +1,500 ms（`SYNC_CLOCK_CONSTANTS.reAnchorThresholdMs`）超えて先行し `REANCHOR_LIVE` が発火（`client/src/media/sync-clock.ts:165`）。`CATCHUP`/`BUFFER_HOLD` 抑止（AC-34）は `LIVE` のため不適用。
5. `audioPlayer.reanchorToLiveTarget(head.ptsUs)` が音声バッファを一括破棄し再生位置がライブ端へジャンプする。
- **Phase 0 実測**: 8 秒バースト（237 フレーム@30fps）→ HUD `BUF L:7.9s` まで音声蓄積 → `drops.pre_decode=190`・`drop_late=52`・`signedDriftMs=+2385` → `stale_drop reason=live_edge_reanchor` 248 パケット破棄 → `BUF L:7.9s → 1.5s`（約 6.4 秒ジャンプ）。同一窓で `stale_drop reason=underrun_recovery_prune count=12` も観測（音声側剪定 `pruneBacklogOnRecovery` の連座、`client/src/media/audio-playback-scheduler.ts:299-314`）。

### 1.3 症状 1 のメカニズム: 上限境界近傍の evict → WAIT → 再 evict 振動

- 2〜3 秒の途絶でも直前の揺らぎやフレーム境界により 91 枚上限をわずかに超えると部分 GOP が破棄され、映像が 1 秒超の `WAIT` へ落ちる。待機中も後続到着で再び上限に達するのを繰り返し、音声は 1.0x で正常なまま映像だけ一桁 FPS になる。
- **Phase 0 実測**: クリーンな 2.5 秒滞留（75 < 91 枚）では破棄ゼロで正常回復（22 FPS 一時的低下のみ）。再現窓の `streamingKind` は全程 `LIVE` であり、一桁 FPS が `CATCHUP` 中の別ボトルネック（CatchupPacer フローゲート・syncClock 計画連鎖）である可能性は決定論的に否定。症状 1 の持続変種は境界近傍振動であり、波状滞留（D3 実験 §8）で再現・根治確認する。

### 1.4 根本原因 B: HUD 表示と内部状態の乖離、`localVideoBufferedMs` の計測不整合

- `selectHudModeBadge` は内部 `LIVE` のまま `localBufferedMs >= 800 ms` で `BUF L:x.xs` を表示する（`shared/src/state/streaming-fsm-selectors.ts:82-93`）。Phase 0 で滞留中に HUD が `BUF L:0.1s S:2.3s` を `LIVE` のまま表示することを実測。
- `buildStatsSnapshot` の `localVideoBufferedMs` が復号後スロット 16 枚分のみを計上し pre-decode 圧縮深度を除外している（`client/src/media/playback-stats.ts:124`）。一方 `PLAYBACK_FEEDBACK` は合算する（`client/src/media/playback-feedback.ts:20-22`）。このため HUD の `BUF L:` が実質 `localAudioBufferedMs` に支配され、映像の圧縮層蓄積量が見えない。

---

## 2. 設計裁定（AGY 設計相談 2026-12-06・検証メモ済）

| 論点 | 裁定 | 根拠要点 |
| :-- | :-- | :-- |
| 移行経路 | **案 B**: 既存 `RESET_PLAYBACK_PIPELINE` + `CONFIG` 再送 + ring 再シーディングの単一経路（AC-25 検証済み）を再利用し、サーバーtrigger のみ追加 | 案 A（シームレス引き継ぎ）は「移行由来 vs 再接続由来の同一 epoch `STREAM_STATE CATCHUP` 区別」にプロトコル discriminator とサーバー二系統移行パスを要し、デコーダエラー回復窓で脆弱。案 B の 80 ms 級音声再バッファは通信途絶回復窓に埋没し、再生位置ジャンプ 0 はアンカー意味論（確認済み PTS キーフレーム再シーディング）で保証済み |
| FSM イベント | **新イベント `STREAM_LAG_DETECTED` 新設**（`SOCKET_CONGESTED` 再利用・`LIVE_CONGESTION_DETECTED` リネームとも却下） | 構造化ログ `streaming_transition.trigger` でソケット水位超過と E2E 遅延超過を判別可能（E シナリオ機械判定に必須）。`SOCKET_CONGESTED` の `ENTER_LIVE_HYSTERESIS` フォールバックはソケット水位固有意味論であり、lag 検知の低遅延 3 条件ゲートはサーバー側 dispatch ゲートで満たす |
| 検知信号 | **`unconsumedLagMs` 主信号一本** + 持続 500 ms デバウンス + フィードバック鮮度 ≤ 5,000 ms + `ingest` 経路評価併用 | `clientBufferedMs ≤ unconsumedLagMs` が常時成立（受信 PTS ≤ 生成 PTS・確認済み ≤ 受信）ため `unconsumedLagMs` がトンネル滞留＋ローカル蓄積の双方を包含する SSOT。`BUFFER_HOLD` 占有率（仕様 03 §2.4）と基準点が完全一致。フィードバック受信時のみ評価だと双方向断（c2s も滞留）で永遠に不発 → `ingest` 評価で t ≈ 2.5 秒に確実に発火 |
| クライアント方針 | **3 射影完全対称化**: 新 pure セレクタ `selectClientBufferingMode(state, ctx)` 単一正典から pre-decode 方針・ライブエッジ再アンカー方針・音声 backlog 方針を導出。`LIVE` かつプライマリかつ `targetBufferMs > 0` で `LOSSLESS`（accumulate + `SUPPRESS` + `ACCUMULATE`） | 音声側 `underrun_recovery_prune`（Phase 0 実測 count=12）を封じるため音声 `ACCUMULATE` が必須。`ctx.hasPrimaryAuthority` を含めないと `SECONDARY_STREAMING` まで `accumulate` 化し低遅延 3 条件に違反する。`SUPPRESS` 下の最終安全網は AC-15/19/35/36/37 が既に稼働（ハングの穴ゼロ） |
| 統計統一 | `buildStatsSnapshot().localVideoBufferedMs` に pre-decode PTS 深度を加算し shared 純関数 `calculateEffectiveVideoBufferedMs` で `PLAYBACK_FEEDBACK` と単一正典化 | 現行の除外を固定する AC は specs 04/07/08 のいずれにも存在しない。RTT ゼロキュー判定（`slice-hud-presentation.ts:214-215`）と WS 切断時ローカル生存判定（`slice-auth-session.ts:298`）も同時に厳密化される |
| AC 配置 | spec 03 **AC-27〜AC-29** / spec 04 **AC-38〜AC-40** 新設 | spec 04 は同一 base の未マージ PR #209 が AC-35〜37 を使用済みのため提案書の AC-35/36 案から繰上げ。デバウンス・鮮度切れ非発火は原子性原則により AC-29 へ分離 |

---

## 3. 採用設計

### 3.0 単一整合モデル

> **`targetBufferMs > 0` の非 `INTERACTIVE` プライマリでは、通信経路（直接 TCP / Cloudflare Tunnel / リバースプロキシ）に依らず、エンドツーエンドの実滞留が拡大した時点で無欠落タイムシフト（`CATCHUP`）へ移行し、クライアント側でも設定 `targetBufferMs` の範囲内は映像・音声を対称に保持して連続再生する。**
> **`INTERACTIVE`・`SECONDARY_STREAMING`・`targetBufferMs === 0` の低遅延優先 3 条件は厳格に維持する。**

### 3.1 shared（単一遷移関数・SSOT・Stub-First 対象）

- `shared/src/state/streaming-fsm-types.ts`: `StreamingEvent` に `{ type: "STREAM_LAG_DETECTED"; targetBufferMs: number; resumePtsUs: number | null }` を追加。`ClientBufferingMode = "NONE" | "LOW_LATENCY" | "LOSSLESS"` と `ClientBufferingContext { hasPrimaryAuthority; targetBufferMs }` を追加。
- `shared/src/state/streaming-fsm-transition.ts`:
  - `LIVE` の `SOCKET_CONGESTED` / `STREAM_LAG_DETECTED` の両方で `targetBufferMs > 0 && resumePtsUs !== null` の `CATCHUP` 移行を共通ヘルパー（effects `[BROADCAST_STATE, START_CATCHUP_PACER]`・epoch 不変）へ集約。
  - `STREAM_LAG_DETECTED` のフォールバックは `SOCKET_CONGESTED` と異なり `effects: []`（no-op。低遅延 3 条件のゲートはサーバー側 dispatch ゲートが唯一所有し、遷移関数は二重ゲートを持たない）。
  - `STANDBY` / `INTERACTIVE` / `CATCHUP` / `BUFFER_HOLD` の `STREAM_LAG_DETECTED` はすべて自己遷移 no-op（`assertNever` 網羅維持）。
- `shared/src/state/streaming-fsm-selectors.ts`: `selectClientBufferingMode(state, ctx)` 純粋セレクタ追加（§2 裁定表の射影）。
- `shared/src/geometry/watermarks.ts`:
  - `LIVE_LAG_MIGRATION_CONSTANTS = { maxThresholdMs: 2_000; minThresholdMs: 800; targetBufferRatio: 0.8; sustainMs: 500 }`。
  - `calculateLiveLagMigrationThresholdMs(targetBufferMs, ringBufferMaxSeconds)`: `targetBufferMs <= 0` → `null`。base = `min(maxThresholdMs, max(minThresholdMs, round(targetBufferMs * targetBufferRatio)))`。`BUFFER_HOLD` 発動時間（`ringBufferMaxSeconds * 1000 * triggerOccupancyRatio`）厳密に未満を構造保証のため `min(base, max(0, holdCeilingMs - 1))`。
  - `calculateEffectiveVideoBufferedMs(decodedSlotBufferedMs, preDecodePtsDepthMs)`: 非負クランプ合算（§3.3 の単一計算）。

### 3.2 server/streaming（E2E 遅延検知）

- `server/src/domains/streaming/slice-feedback.ts` (`FeedbackTracker`):
  - 単一フィールド `lagExceededSinceMs: number | null` のみ保持（No Boolean Soup）。`clearSnapshot()` でリセット。
  - `evaluateLiveLagMigration()`: すべて充足で `core.commit({ type: "STREAM_LAG_DETECTED", targetBufferMs, resumePtsUs: Number(confirmedPtsUs) })`。
    1. `state.kind === "LIVE"` かつプライマリ権威存在
    2. `calculateLiveLagMigrationThresholdMs(...)` が非 `null`
    3. `primaryConfirmedPtsUs !== null` かつ `ringBuffer.getStats().latestMediaPtsUs !== null`
    4. `session.getPrimarySyncMetadata().primaryFeedbackAgeMs !== null` かつ `<= PROTOCOL_TIMING.primaryFeedbackMaxAgeMs`（5,000 ms）
    5. `unconsumedLagMs = max(0, (latestGeneratedPtsUs − primaryConfirmedPtsUs) / 1_000) > thresholdMs` が `sustainMs`（500 ms）以上持続
  - 評価入口は `handlePrimaryFeedback` と `evaluateOccupancy`（`ingest` 経路）の双方（双方向断対応）。`state.kind !== "LIVE"` では `lagExceededSinceMs = null` を維持（`INTERACTIVE → LIVE` 復帰直後のチャタリング防止・`targetBufferMs > 0` では `CATCHUP` からの自動 `LIVE` 復帰がないため移行ループは構造上発生しない）。
- 移行後の配送は既存 `startMigrationCatchup`（`slice-join-catchup.ts:125-143`）の単一経路: `STREAM_STATE CATCHUP` ブロードキャスト → `CONFIG` 再送 → 確認済み PTS キーフレーム再シーディング → ヒステリシスリセット。`streamEpoch` は進めない（AC-25 と同一意味論）。
- `streaming-controller.ts`: epoch 前進遷移時の `feedback.clearSnapshot()` 既存経路に lag 追跡リセットを含める。

### 3.3 client/media（3 射影対称化・統計統一）

- `client/src/media/pre-decode-queue.ts` (`derivePreDecodePolicy`): `selectClientBufferingMode` ベースへ変更。`LOSSLESS` → `accumulate`（`calculateClientAccumulateMaxDepthMs(targetBufferMs)`・`ringBufferMaxBytes` 48 MiB）、`LOW_LATENCY` / `NONE` → `live_bound`（`calculateVideoFeedDepthLimit(targetFps)`・従来どおり）。
- `client/src/media/playback-sync-step.ts`:
  - `selectLiveEdgeReanchorPolicy(state, ctx)`: `LIVE` かつ `LOW_LATENCY` のみ `ALLOW`、それ以外 `SUPPRESS`（`ctx` は kernel の `hasPrimaryAuthority()` / `targetBufferMs()` から構築）。
  - 音声 backlog 方針供給を `audioBacklogPolicyFromBufferingMode(selectClientBufferingMode(...))` へ統一。
- `client/src/media/audio-player-state.ts`: `audioBacklogPolicyFromQueueKind` を `audioBacklogPolicyFromBufferingMode(mode)` へ置換し**旧関数を同時削除**（`LOW_LATENCY` → `LIVE_BOUND`、`LOSSLESS` / `NONE` → `ACCUMULATE`）。
- `client/src/media/playback-stats.ts` / `playback-feedback.ts`: 双方の映像ローカルバッファ計算を `calculateEffectiveVideoBufferedMs(activeQueue bufferedMs, preDecodeQueue.ptsDepthMs())` の単一経路へ統一（旧インライン計算を同時削除）。

### 3.4 旧資産の同時削除

- `audioBacklogPolicyFromQueueKind`（`audio-player-state.ts:24-34`）と参照 1 箇所（`playback-sync-step.ts:79`）。
- `playback-stats.ts:124` と `playback-feedback.ts:20-22` の個別計算。
- `liveRetainCoverageMs` は低遅延 `live_bound` 経路の coverage 式（`calculateVideoFeedDepthLimit`）で現役のため**削除しない**（提案書 §4 Step 3 の「不要になる場合」条件は不成立と確定）。

---

## 4. 境界値計算と暫定定数

- 閾値式 `min(2000, max(800, round(targetBufferMs * 0.8)))`:
  - `targetBufferMs = 10,000`（既定）→ 2,000 ms。定常 `LIVE` の `unconsumedLagMs` はネットワーク＋パイプライン遅延典型 200〜700 ms 帯にあり誤発火しない（Phase 0 実測の定常 `BUF L` ≈ 0.2〜0.7 秒と整合）。
  - `targetBufferMs = 2,000`（プリセット）→ 1,600 ms。`targetBufferMs = 1,000` → 800 ms（下限クランプ）。
  - `BUFFER_HOLD` 発動時間 51 秒（60 秒 × 0.85）を大幅に下回り、「滞留蓄積 → 移行 → 排水」の順序構造を構造保証（hold は最終安全網として温存）。
- 持続 500 ms: 250 ms フィードバック 2 周期に相当し、単発スパイクを除外しつつ 2 秒級途絶では途絶中〜直後に発火する。
- 鮮度 5,000 ms: `PROTOCOL_TIMING.primaryFeedbackMaxAgeMs` 正典をそのまま採用（新規定数なし）。
- 上記閾値・持続値は暫定値として仕様 03 §6 に記録する。確定は境界値シミュレーション（D2/D3 実験）＋実機テレメトリ（`streaming_transition.trigger` 別件数・誤発火 0 件）によるキャリブレーションで行う。

---

## 5. 却下した案

| 案 | 却下理由 |
| :-- | :-- |
| 案 A: シームレス移行（`lastLiveSentPtsUs` 起点 pacer 接続・クライアント無リセット・liveQueue → catchupQueue 引き継ぎ） | 同一 epoch の「移行由来 `CATCHUP`」と「再接続由来 `CATCHUP`」を区別するプロトコル discriminator（`STREAM_STATE` 拡張または別制御メッセージ）とサーバー二系統移行パスの二重化が必要。デコーダエラー回復窓・双方向断中の滞留パケット掃討で脆弱。得られる追加効果（80 ms 級音声再バッファの除去）は通信途絶回復窓に埋没し、体感差は小さい |
| `clientBufferedMs` を検知信号に併用 | `clientBufferedMs ≤ unconsumedLagMs` が常時成立するため情報量ゼロ（被包含）。信号二本化は閾値意味論の重複とチューニング二重管理を生む |
| フィードバック受信時のみ評価 | 双方向断（WS 未切断で c2s `PLAYBACK_FEEDBACK` も滞留）で永遠に不発。`ingest` 経路評価を併用して双方向断も t ≈ 2.5 秒で発火させる |
| `SOCKET_CONGESTED` 再利用 | `ENTER_LIVE_HYSTERESIS` フォールバックのソケット水位固有意味論と不整合。構造化ログの trigger 判別が消え、E シナリオ機械判定と将来デバッグの両方で観測盲点になる |
| `LIVE_CONGESTION_DETECTED` 汎化リネーム | 同じく trigger 判別が消え、`shared/`・`server/`・`client/`・既存 AC-11/25/26 テストへの波及が大きい |
| `REANCHOR_LIVE` を `targetBufferMs > 0` の `LIVE` で `ALLOW` 維持 | バースト流入の一時深度差で音声が剪定され症状 2 が再発する（Phase 0 実測の連座経路そのもの）。サーバー移行通知到着前の窓（数秒）の無欠落保持はクライアント側 3 射影で構造的に保証する |

---

## 6. AC ↔ テスト対応表（実装 PR 本文にも記載する）

| AC | 仕様書 | テスト `describe` | テストファイル |
| :-- | :-- | :-- | :-- |
| AC-27 (E2E 遅延超過による `LIVE → CATCHUP` タイムシフト移行) | 03 | `Spec 03 AC-27 (shared FSM 遷移) エンドツーエンド実滞留超過による CATCHUP タイムシフト移行`（純遷移行）／`Spec 03 AC-27 (server streaming 振る舞い) エンドツーエンド実滞留超過による CATCHUP タイムシフト移行`（`ws.bufferedAmount === 0` のままフィードバック遅延超過で移行・無欠落再供給） | `shared/test/streaming-fsm.test.ts`・`server/test/unit/streaming-engine.test.ts` |
| AC-28 (低遅延 3 条件における E2E 遅延非遷移) | 03 | `Spec 03 AC-28 (shared FSM 遷移) 低遅延 3 条件におけるエンドツーエンド実滞留非遷移`（遷移 no-op 行）／`Spec 03 AC-28 (server streaming 振る舞い) 低遅延 3 条件におけるエンドツーエンド実滞留非遷移`（dispatch ゲート: `targetBufferMs = 0` / `INTERACTIVE` / プライマリ＋セカンダリ構成でのセカンダリ遅延フィードバック投入） | `shared/test/streaming-fsm.test.ts`・`server/test/unit/streaming-engine.test.ts` |
| AC-29 (単発スパイクおよびフィードバック鮮度切れ時の非移行) | 03 | `Spec 03 AC-29 単発スパイクおよびフィードバック鮮度切れ時の非移行` | `server/test/unit/streaming-engine.test.ts` |
| AC-38 (`targetBufferMs > 0` プライマリ `LIVE` の圧縮蓄積耐性と低遅延境界分離) | 04 | `Spec 04 AC-38 selectClientBufferingMode 純粋セレクタ（3 射影の単一正典）`（マトリクス）＋`Spec 04 AC-38 LOSSLESS 圧縮蓄積耐性と低遅延境界の分離`（8 秒バーストで `pre_decode` 破棄 0・INTERACTIVE/セカンダリは従来挙動維持） | `shared/test/streaming-fsm.test.ts`・`client/test/playback-avsync.test.ts` |
| AC-39 (`targetBufferMs > 0` プライマリ `LIVE` の再アンカー・音声剪定抑止) | 04 | `Spec 04 AC-39 LOSSLESS のライブエッジ再アンカー・音声剪定抑止`（`SUPPRESS` + `ACCUMULATE` で `underrun_recovery_prune` / `REANCHOR_LIVE` とも不発・再生位置ジャンプなし。`targetBufferMs === 0` では従来どおり発火） | `client/test/playback-avsync.test.ts` |
| AC-40 (映像ローカルバッファ統計と `PLAYBACK_FEEDBACK` の単一正典一致) | 04/08 | `Spec 04 AC-40 映像ローカルバッファ統計の単一正典一致`（`getStatsSnapshot().localVideoBufferedMs` == `PLAYBACK_FEEDBACK.videoBufferedMs` == `calculateEffectiveVideoBufferedMs` 合算値） | `client/test/playback-avsync.test.ts` |

既存テストの fixture 整合（同一コミット内）: `selectLiveEdgeReanchorPolicy` 署名変更（`ctx` 追加）に伴う AC-34 describe の LIVE アサーション、`audioBacklogPolicyFromQueueKind` 参照の置換、仕様 04 AC-21/AC-27 describe の低遅延スコープ明示（`setTargetBufferMs(0)` またはセカンダリ fixture）。

---

## 7. 実装スコープ（Stub-First 順序）

1. 仕様・ドメイン先行更新（本書＋specs 03/04/08＋docs/domain 2 件＋architecture §3.5・同一 PR）。
2. `shared/` Stub-First: 型 → 遷移関数 → セレクタ → watermarks 純関数 → 遷移表・境界テスト（RED → GREEN）。
3. サーバー E2E 遅延検知: AC-27/28/29 RED → `slice-feedback.ts`（FeedbackTracker の二経路評価・dispatch ゲート）実装 → GREEN。
4. クライアント 3 射影対称化＋統計統一: AC-38/39/40 RED → 実装＋旧資産同時削除 → GREEN。
5. 品質ゲート全 PASS（`npm run check` / `npm test` / `npm run build`）→ 実機検証（§8）。

変更ファイル一覧: `shared/src/state/streaming-fsm-types.ts`・`streaming-fsm-transition.ts`・`streaming-fsm-selectors.ts`・`shared/src/geometry/watermarks.ts`・`server/src/domains/streaming/slice-feedback.ts`・`client/src/media/pre-decode-queue.ts`・`playback-sync-step.ts`・`audio-player-state.ts`・`playback-stats.ts`・`playback-feedback.ts`＋対応テスト 4 ファイル（`shared/test/streaming-fsm.test.ts`・`shared/test/geometry.test.ts`・`server/test/unit/streaming-engine.test.ts`・`client/test/playback-avsync.test.ts`）＋docs 7 ファイル。

---

## 8. 実機検証（TrueNAS 検証インスタンス・本番非接触）

lab ハーネス `stall_burst`（WS 非切断 s2c 滞留→一括フラッシュ・`dir: both` で双方向断も再現可能）を使用し、検証コンテナ（本番ポート以外・独立データディレクトリ）で実行する。

| ID | シナリオ | 合格基準（機械判定） |
| :-- | :-- | :-- |
| E1a | 2.5 秒滞留→回復（30 fps・`targetBufferMs=10000`） | 回復後 5 秒以内 `renderedFps >= 27`・一桁 FPS 継続 0 回・`drops.pre_decode === 0`・`drops.slot_evict === 0`・音声 `underrun`/`stale_drop` 増加 0・`streamEpoch` 不変・再生位置ジャンプなし |
| E1b | 同上 60 fps | 同上（`renderedFps >= 54`） |
| E2a | 8 秒滞留→回復 | `BUF L:` が約 8 秒まで増加して破棄されず維持（`REANCHOR_LIVE` / `live_edge_reanchor` / `live_jump` すべて 0 件）・`renderedFps >= 27` で 60 秒以上連続タイムシフト再生継続・`streamEpoch` 不変 |
| E2b | 15 秒滞留→回復（`targetBufferMs` 超過） | クライアント側 `BUF L: ~10s`・残余はサーバー側 `BUF S:` で保持・再生位置ジャンプなし・`renderedFps >= 27` で連続再生継続 |
| E3 | 10 秒真切断→再接続（`link_break`・回帰確認） | `streamEpoch` 不変で `CATCHUP` 再開・10 秒破棄なし・連続再生維持 |
| E4 | 明示 LIVE 復帰＆低遅延回帰 | `live_tap` で `streamEpoch` 更新＋`LIVE` 復帰（`|avDriftMs| <= 60 ms`）。`targetBufferMs=0` 中に 5 秒滞留で `CATCHUP` 非遷移（低遅延維持）。`INTERACTIVE` サブケースはハーネス既知制約のためユニットテスト（AC-28）で担保 |
| D1 | 双方向 s2c+c2s 同時滞留 8 秒 | 滞留開始 2.5 秒 ± 0.5 秒に `streaming_transition { trigger: "STREAM_LAG_DETECTED" }` が 1 回発火・`streamEpoch` 不変・復旧時 `stale_drop`（`live_edge_reanchor` / `underrun_recovery_prune`）0 件・ジャンプ 0・復旧 4 秒以内 FPS >= 28 |
| D2 | 1.8 秒滞留（閾値 2.0 秒未満・サーバー非移行）＋音声枯渇誘発 | `LIVE` 維持のまま `pre_decode` 破棄 0・`underrun_recovery_prune` 0・再生位置ジャンプ 0・1.0x 継続（柱 2 の音声 `ACCUMULATE` 対称化の単独検証） |
| D3 | 波状境界滞留（3.5 秒→2 秒開放→3.5 秒） | 1 波目で `CATCHUP` 移行・`pre_decode` 破棄 0・全窓で一桁 FPS 持続 0 秒（症状 1 の持続変種の根治確認） |
| D4 | 低遅延 3 条件 4 秒滞留 | `targetBufferMs=0` は実機（E4_zero）、`INTERACTIVE` / セカンダリはユニットテスト（AC-28）で担保 |

監視項目: サーバー `streaming_transition` の `trigger` 別件数（`STREAM_LAG_DETECTED` vs `SOCKET_CONGESTED`）と発火遅延・`streamEpoch` 不変性、クライアント `stale_drop` reason 別 0 件、`|stats.localVideoBufferedMs − feedback.videoBufferedMs| <= 1 ms`、滞留復旧時の HUD `BUF L` が実圧縮深度を表示すること。

---

## 9. ロールバック

本 PR は新規イベント・新規セレクタ・新規純関数の追加とクライアント方針の分岐変更に限られ、プロトコル wire フォーマットは不変（`STREAM_STATE` ペイロード変更なし）。revert 時は旧 `SOCKET_CONGESTED` 経路・旧 `live_bound` 方針・旧統計計算がそのまま機能する（低遅延 3 条件・CATCHUP 平衡・BUFFER_HOLD はすべて不変）。移行自体が既存 AC-25 経路の trigger 追加のみであるため、ロールバックは本 PR の revert 1 点で完結する。
