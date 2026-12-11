# ドメインモデル: ストリーミング配信コンテキスト

## 1. コンテキスト定義とスコープ

- 責任:
  - 配信・視聴状態 `StreamingState`（`STANDBY` / `INTERACTIVE` / `LIVE` / `CATCHUP` / `BUFFER_HOLD`）の排他的カプセル化と、`shared/src/state/streaming-fsm.ts` の単一純粋遷移関数 `transitionStreamingState` へのイベント投入・宣言的 `effects` 実行の唯一の実行シェル（`StreamingController.commitTransition`）。
  - エンコーダ出力パケット（`EncodedMediaPacket`）の中継: 世代選別（`isCurrentStreamEpoch`）、リングバッファ蓄積（`MediaRingBuffer`）、キュー選択（`selectQueueKind` に基づく `LIVE` 経路 / `CATCHUP` 経路 / セカンダリ送付）。
  - ソケット単位の LIVE バックプレッシャー（`SocketLiveHysteresis`、ビットレート連動水位）と GOP ドロップ。
  - 追っかけ排水のリンク認識フロー制御（`CatchupPacer`、EWMA 排水レート・ソケットガード・バースト間隔）。
  - リングバッファ未消費占有率の評価（`calculateBufferHoldOccupancy`、唯一基準点 = セッションのプライマリ/`ACTING_PRIMARY` 確認済み PTS）と `BUFFER_HOLD` 発動・解除の要求発行。
  - クライアント向け制御フレーム生成: `STREAM_STATE` / `BUFFER_HOLD` / `PONG` / `SERVER_STATS` / `BROWSER_STATUS`（`encodeServerControlFrame`）とメディアフレーム（`encodeMediaFrame`）。（なお `PAGE_INFO` / `SETTINGS_UPDATED` の各認証済みセッションへの直接ブロードキャストは `app` 層が担う）。
- スコープ外（明示的に他コンテキストへ委譲するもの）:
  - WS トランスポート lifecycle・認証ルーティング・制御フレームのデコードとロール gating（`app/coordinator.ts` + `server/interfaces`）。
  - 電源 FSM、`autoSleepTimer` / `holdExpireTimer` の稼働と排他（`domains/power` が唯一所有。本コンテキストは宣言的 `REQUEST_POWER_HOLD` / `REQUEST_POWER_RESUME` を発行するのみ）。
  - `streamEpoch` の採番・発行権限（`encoder.advanceEpochAndResetClock()` が進め、本コンテキストは消費して世代選別に使うのみ）。
  - セッションロール遷移・昇格猶予・確認済み PTS の保存（`domains/session`）。
  - 寸法アライメント計算（`shared/src/geometry`）とリサイズ デバウンス実行（`app/coordinator.ts`）。
  - メトリクス窓集計・テレメトリ書き出し（`coordinator.recordEncodedPacket` / `startServerStatsTimer` → `domains/observability`）。
- 対応ディレクトリ: `server/src/domains/streaming`（共有正典は `shared/src/state/streaming-fsm.ts` と `shared/src/geometry/watermarks.ts`）

### `app/coordinator.ts` との責務境界（本書の中心論点）

- ドメイン側（`domains/streaming` へ寄せる）: `StreamingState` を変更・参照する全判断（キュー選択、ヒステリシス、占有率評価、CATCHUP pacing、PONG 内容生成、`STREAM_STATE` / `BUFFER_HOLD` / `BROWSER_STATUS` / `SERVER_STATS` ブロードキャスト内容）と `MediaRingBuffer` / `CatchupPacer` / `SocketLiveHysteresis` の所有。
- app 層として薄く残す（配線のみ）: WS open / binary message / close のハンドオーバ（`handleWsOpen` / `handleWsBinaryMessage` / `handleWsClose`）、フレーム decode とロール gating、REST/WS API 表面、複数ドメインを跨ぐ saga（`resetDualEncoderPipeline`）、リクエスト単一化（`inFlightInteractiveReset` のみ。hold 側の単一化は `PowerService.enqueue()` が唯一所有 = §7 裁定 2）、デバウンス（`scheduleResize` / `enqueueResize`）、統計窓（`recordEncodedPacket` / `startServerStatsTimer`）。
- 判定基準: 「`StreamingState`・バッファ水位・世代選別を読む/書く判断なら domain、トランスポート・跨ドメイン実行順・API 表面なら app」。coordinator に残存する灰色領域の帰属は §7 の確定済み裁定（2026-11-29）に従う。

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| ストリーム世代 ID | `streamEpoch` | エンコーダ再起動・電源復帰・配信リセット・寸法変更のたびに 1 ずつ単調増加する UInt32BE。全メディアパケットと状態制御へ付与し不一致を即時破棄 | `generationId`, `epochId` |
| ストリーミング状態 | `StreamingState`（`STANDBY` / `INTERACTIVE` / `LIVE` / `CATCHUP` / `BUFFER_HOLD`） | 排他的判別ユニオン。遷移は `transitionStreamingState` のみ | `isLive` 等の bool 群, `buffering`（CATCHUP の別称として） |
| 単一遷移関数 | `transitionStreamingState(state, event) => { nextState, effects }` | 状態×イベント判定の唯一正典（`assertNever` 網羅）。呼び出し元はイベント投入と effects 実行のみ | — |
| 純粋セレクタ | `selectQueueKind`, `isInputAllowed`, `shouldSuppressMediaSend`, `shouldPauseGeneration`, `selectHudModeBadge` | 状態依存判断の唯一の読み口。散在 `if` 禁止 | — |
| 送出キュー種別 | `QueueKind`（`NONE` / `LIVE` / `CATCHUP`） | `selectQueueKind` が返す送り先選別 | — |
| LIVE ヒステリシス | `SocketLiveHysteresis`（GOP ドロップモード、`calculateLiveWatermarks`） | ソケット残量に基づくビットレート連動 2 段水位。音声は GOP ドロップ対象外 | — |
| サーバーリングバッファ | `MediaRingBuffer`（既定 60 秒 / 48 MiB） | GOP 単位退避・CONFIG 別保持の履歴バッファ | — |
| 追っかけ排水 | `CatchupPacer`（`getFlowProfile`, `recordProgress`, `recordSocketStall`) | リンク認識フロー制御で CATCHUP キューを排水 | `pause`, `stall`（BUFFER_HOLD の別称として） |
| 供給窓（実効ウィンドウ） | `CatchupFlowProfile.effectiveWindowMs`（`calculateCatchupFlowProfile`） | CATCHUP 送出ゲート `max(entry PTS − 基準点, クライアント滞留) ≤ 実効ウィンドウ` の上界。目標バッファ深度以下であり、クライアントの破棄窓（不変条件 11）より厳密に小さい | 「送出バッファ」「目標深度」との混用 |
| 未消費占有率 | `calculateBufferHoldOccupancy` + 基準点 `getPrimaryConfirmedPtsUs` | 最新生成 PTS・プライマリ確認済み PTS・未消費バイトから算出する生成停止判定指標 | ソケット送出カーソルと混在不可 |
| 確認済み PTS | `getPrimaryConfirmedPtsUs`（`SessionRegistry` 所有） | 現世代プライマリ（不在時 `ACTING_PRIMARY`）の音声実再生地点。streaming は参照のみ | — |
| 生成一時停止 | `BUFFER_HOLD` | サーバー側残量 `>= 10 秒`（または未消費容量 `>= 48 MiB × 85%`）でサーバー生成のみ停止（送出継続）。解除は送出完了かつローカル含む全体残量 `<= 250 ms` または操作・リセット・奪取 | `pause`, `stall` |
| 配信リセット | stream reset（`handleStreamReset` / `POST /api/stream/reset`） | V/A 両エンコーダと両デコーダをリセットし新 `streamEpoch` で LIVE 再開する単一経路 | `restart`（ブラウザ再起動は browser restart と呼ぶ） |
| 操作タイムアウト | `INTERACTION_TIMEOUT_MS`（4,000 ms） | `INTERACTIVE` から `LIVE` への自動復帰までの猶予 | — |

## 3. ドメインイベントとコマンド

| 名称 | 種別（command / event） | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `SESSION_ACTIVATED` | event | `coordinator.handleWsAuthMessage` → `handleSessionActivated`、`power.onPowerActive` | `streamEpoch`, `resumeCatchup?: { targetBufferMs, resumePtsUs }` | `StreamingController` | 済み（shared streaming-fsm） |
| `USER_INTERACTION` | event | `coordinator.runInteractiveAction` → `handleUserInteraction`、`power.onPowerHoldExited("INTERACTION")` | `atMs`, `newStreamEpoch` | `StreamingController` | 済み。遷移が `REQUEST_POWER_RESUME` / `ADVANCE_EPOCH_AND_RESET` を宣言し、外部実行は `StreamingLifecyclePort` 経由 |
| `INTERACTION_TIMEOUT` | event | `StreamingController.armInteractionTimer`（`Clock`） | なし | `StreamingController` | 済み |
| `CATCHUP_DRAINED` | event | `CatchupPacer.onDrained` コールバック（`targetBufferMs === 0` 時のみ発火。`targetBufferMs > 0` では pacer は武装維持で発火しない） | なし | `StreamingController` | 済み（仕様 03 AC-23 / AC-24） |
| `SOCKET_CONGESTED` | event | `SocketLiveHysteresis.evaluatePacket` の `congestionTriggered`（`IngestRouter` が settings の `targetBufferMs` とプライマリ確認済み PTS を添えて投入） | `targetBufferMs`, `resumePtsUs: number \| null` | `StreamingController` | 済み（`LIVE` かつ `targetBufferMs > 0` かつ `resumePtsUs` 既知で `BROADCAST_STATE` + `START_CATCHUP_PACER` をこの順で宣言する `CATCHUP` 遷移（先頭から順次実行: ブロードキャストが先）。それ以外は `ENTER_LIVE_HYSTERESIS` 宣言のみ。`INTERACTIVE` では従来どおり自己遷移しない。仕様 03 §2.3/§2.4 / AC-25・AC-26） |
| `STREAM_LAG_DETECTED` | event | `slice-feedback.ts` の `evaluateLiveLagMigration` 二経路評価（`handlePrimaryFeedback` 受信時とメディア投入時の占有率評価）。未消費遅延 `unconsumedLagMs` が閾値 (`calculateLiveLagMigrationThresholdMs`) を 500 ms 持続超過した時点で投入（低遅延 3 条件・フィードバック鮮度切れは dispatch ゲートで排除） | `targetBufferMs`, `resumePtsUs: number \| null` | `StreamingController` | 済み（`LIVE` では `SOCKET_CONGESTED` と同一の `[BROADCAST_STATE, START_CATCHUP_PACER]` effects で `streamEpoch` を進めずに `CATCHUP` へ遷移。フォールバック・非 `LIVE` 状態は no-op 自己遷移（`ENTER_LIVE_HYSTERESIS` は発火しない）。仕様 03 §2.4 / AC-27〜AC-29） |
| `HOLD_THRESHOLD_REACHED` | event | `power.onPowerHoldEntered`（`requestBufferHold` 要求後の電源側コミット） | `atMs` | `StreamingController` | 済み |
| `HOLD_DRAINED` | event | `power.onPowerHoldExited`（`reason === "DRAINED"`） | `newStreamEpoch` | `StreamingController` | 済み |
| `POWER_SLEEP` | event | `power.onPowerSleep` | なし | `StreamingController` | 済み |
| `STREAM_RESET` | event | `coordinator.resetStream` / `ResizeController.enqueue`（`PowerService.runSerialized` と直列化・`ACTIVE` 時のみ） / 認証時 `requiresDualEncoderReset` → `handleStreamReset` | `newStreamEpoch` | `StreamingController` | 済み |
| `ENTER_STANDBY` | event | サーバー側投入箇所なし（shared 定義。`reason`: `UNAUTHENTICATED` / `REAR_STANDBY` / `SLEEP_PAUSED`） | `reason` | `StreamingController` | 済み（サーバー側では `POWER_SLEEP` が `SLEEP_PAUSED` 相当を兼ねる） |
| `ingestEncodedPacket(packet)` | command | `container.ts` の `encoder.subscribePackets` fan-out | `EncodedMediaPacket` | `StreamingController` | 不要（FSM 非遷移のデータ経路。生成停止・世代・セレクタ判定のみ） |
| `handlePrimaryFeedback(...)` | command | `coordinator`（WS `PLAYBACK_FEEDBACK`、プライマリ限定） | `streamEpoch`, `renderedPtsUs`, `videoBufferedMs`, `audioBufferedMs` | `StreamingController` | 不要（pacer 進捗記録と占有率再評価） |
| `handleSessionActivated(sessionId, streamEpoch, lastAckPtsUs)` | command | `coordinator.handleWsAuthMessage`（`SECONDARY_STANDBY` 以外） | セッション ID・世代・最終 ACK PTS | `StreamingController` | 内部で `SESSION_ACTIVATED`（`resumeCatchup` 付き）へ集約 |
| `buildPongPayload` / `broadcastServerStats` / `broadcastPowerState` | command | `coordinator`（`PING` 応答 / stats タイマー / 電源通知） | 計測値・電源状態 | `StreamingController` | 不要（出力生成） |
| `onPowerActive` / `onPowerSleep` / `onPowerHoldEntered` / `onPowerHoldExited` / `clearBufferAndQueues` | command（`PowerStreamingPort`） | `domains/power`（`PowerService`） | 電源状態・世代・`HoldExitReason` | `StreamingController` | 対応イベント（`SESSION_ACTIVATED` / `POWER_SLEEP` / `HOLD_THRESHOLD_REACHED` / `HOLD_DRAINED`）へ集約 |
| `requestBufferHold()` / `requestExitBufferHold(reason, atMs)` / `requestInteractiveEpochReset(atMs)` | command（outbound、`StreamingLifecyclePort`） | `StreamingController`（占有率評価・操作・`SESSION_ACTIVATED` の effects 実行シェル） | 理由（`DRAINED` / `INTERACTION` / `LIVE_FALLBACK`） | `app/coordinator`（`PowerControllerPort` へ転送） | FSM の宣言的 `effects`（`REQUEST_POWER_HOLD` / `REQUEST_POWER_RESUME`）として集約済み |

## 4. 集約と不変条件

### 集約: StreamingController（ストリーミング配信集約）

- 集約ルート: `StreamingController`（`server/src/domains/streaming/streaming-controller.ts`、`StreamingControlPort extends PowerStreamingPort` を実装）
- 内部メンバー:
  - `state: StreamingState`（`streamEpoch` を内包。`createInitialStreamingState()` で初期化）
  - `socketHysteresis: Map<SessionConnectionId, SocketLiveHysteresis>`（接続単位の GOP ドロップ水位状態）
  - `MediaRingBuffer`（`entries`・`videoConfig` / `audioConfig`・GOP 退避）と `CatchupPacer`（追っかけキュー・EWMA 排水レート・連続 stall）。両者は `container.ts` で構築され本集約境界内のエンティティとして所有される
  - `interactionTimer: TimerHandle | null`（`INTERACTION_TIMEOUT_MS` 専用。電源タイマーは持たない）
  - `lastClientBuffers: ClientBufferSnapshot | null`（世代タグ付きクライアント滞留スナップショット）、`lastInteractionAtMs`, `disposed`
  - `lagExceededSinceMs: number | null`（`STREAM_LAG_DETECTED` のデバウンス専用タイムスタンプ。FeedbackTracker スライス所有の単一フィールドで、独立 boolean フラグを新設しない）
- 不変条件（常に真でなければならない制約）:
1. 状態は `StreamingState` 排他的判別ユニオンただ 1 つで保持し、独立 boolean フラグ（`isLive` 等）での状態表現を禁止する。書き込みは `commitTransition` → `transitionStreamingState` のみで、返却 `effects` は `assertNever` 網羅のシェルで実行する（仕様 03 §2.2 / AC-06）。
2. 世代隔離: メディア投入・プライマリフィードバックは `isCurrentStreamEpoch(packetEpoch, state.streamEpoch)` 不一致で即時破棄する。`streamEpoch` が変わった遷移では `lastClientBuffers = null` と `session.clearPrimaryFeedback()` で基準点を即 `null` へリセットする（仕様 03 AC-01 / AC-09）。
3. ソケット輻輳の責務境界: `INTERACTIVE` および `targetBufferMs === 0` のプライマリでは `SOCKET_CONGESTED` が `nextState = state`・`ENTER_LIVE_HYSTERESIS` 宣言のみを行い（GOP スキップで低遅延維持）、`targetBufferMs > 0` の `LIVE` プライマリかつ `resumePtsUs` 既知では `streamEpoch` を進めずに `CATCHUP` へ遷移して `BROADCAST_STATE` + `START_CATCHUP_PACER` をこの順で宣言する（タイムシフト移行。効果は先頭から順次実行され、ブロードキャストが先。不変条件 13）。`SECONDARY_STREAMING` は本イベントを commit しない（ヒステリシスは per-socket・不変条件 4。仕様 03 §2.3 / AC-11・AC-25・AC-26）。
4. バックプレッシャーは接続単位で完全独立: `SessionConnectionId` ごとに `SocketLiveHysteresis` を保持し、セカンダリの輻輳・遅延・切断はプライマリ送出とエンコーダ稼働へ波及しない。`SECONDARY_STREAMING` へは映像（CONFIG 含む）のみ送り、音声パケットは送らない（`ingestEncodedPacket` の二次配信ループは `mediaType === "video"` のときのみ実行。仕様 03 AC-02、architecture §2.2-2）。
5. LIVE ヒステリシス水位はビットレート連動式の唯一正典: 高水位 = `clamp(round(bps / 8 × 3.0), 512 KiB, 1536 KiB)`、低水位 = `max(96 KiB, round(高水位 × 0.2))`（`calculateLiveWatermarks`）。復帰は残量が低水位以下 **かつ** 新 IDR キーフレーム到達時のみ。音声は GOP ドロップ対象外で `bufferedAmount <= 2 MiB`（`LIVE_HYSTERESIS_BOUNDS.audioMaxBufferedBytes`）で送信。注記: 現行正典（仕様 03 §2.3・`shared/src/geometry/watermarks.ts`）に「固定 768 KiB / 128 KiB」は存在せず、`healthySocketGuardBytes = 128 KiB` は CATCHUP リンク認識の別ガードであり混用しない。
6. `BUFFER_HOLD` 発動・解除閾値は固定: サーバー側残量 `S`（`max(0, totalUnconsumedMs - clientBufferedMs)`、切断時は直前の `clientBufferedMs` を維持）の 10 秒上限（`BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds`）または容量安全網（`48 MiB × 85%`）に対する正規化占有率（`calculateBufferHoldOccupancy`）が `>= 1.0` で `requestBufferHold()`。解除（`shouldResumeFromBufferHold`）は送出キュー空かつ全体残量・ローカル残量ともに `<= 250 ms`（`BUFFER_HOLD_CONSTANTS.resumeRemainingMs`）かつプライマリ存在で `requestExitBufferHold("DRAINED")` を発火し、ローカル保持破棄による映像飛びを防ぐ。セカンダリ位置は計算に入れない（仕様 03 §2.4 / AC-09・AC-10）。
7. 送出抑止と生成停止の分離: 生成側の受け入れゲートは `shouldPauseGeneration`（`STANDBY` / `BUFFER_HOLD`）、CATCHUP 排水コールバックの送出ゲートは `shouldSuppressMediaSend`（`STANDBY` のみ `true`）。`BUFFER_HOLD` 中に既生成バッファの送出を止めてはならない（仕様 03 §2.4、仕様 10 AC-07）。
8. 電源タイマー非所有: `autoSleepTimer` / `holdExpireTimer`（同時稼働禁止・`autoSleepMinutes = 0` でも Hold 中断線で `holdExpireTimer` 再武装）は `domains/power` の `PowerTimers` のみが保持し、本集約は宣言的 `REQUEST_POWER_HOLD` / `REQUEST_POWER_RESUME` を発行するのみ。本集約内の唯一のタイマーは `INTERACTION_TIMEOUT_MS` の `interactionTimer`（仕様 10 §2.4 / AC-02）。
9. `CATCHUP` キュー破棄は世代更新と原子的: `USER_INTERACTION` / `STREAM_RESET` 遷移では `FLUSH_CATCHUP_QUEUE` と `ADVANCE_EPOCH_AND_RESET` が対で宣言され、`catchupPacer.flush()` と `clearBufferAndQueues()`（ringBuffer クリア・ヒステリシス reset・フィードバック基準クリア）が同一 `commitTransition` 内で実行される（仕様 03 AC-12）。
10. 破棄の冪等性: `disposed = true` 後は全入力口が即 return し、pacer flush・ringBuffer clear・設定購読解除・ヒステリシス削除を行う。
11. **供給窓とクライアント破棄窓の厳密分離と 1.0x 保存則**: CATCHUP 送出ゲート窓（`CatchupFlowProfile.effectiveWindowMs` ≤ 目標バッファ深度）とクライアント圧縮蓄積の破棄窓（`calculateClientAccumulateMaxDepthMs`、shared SSOT = 目標 + 蓄積ヘッドルーム）は厳密に分離し、破棄窓 > 供給窓 ≥ 2 GOP を常に維持する（同一境界の共有による 0ms 衝突は GOP 粒度制御の定常発振を生むため不可）。生成 1.0x × 再生 1.0x のもとではリングバックログは自然に変化せず、`B > targetBufferMs` の平衡で `CATCHUP_DRAINED` は発火しない——追っかけは無欠落タイムシフト再生として継続し、復帰は明示的な遷移経路のみ（仕様 03 §2.4 / AC-22、docs/plans/004-catchup-equilibrium.md）。
12. **CATCHUP 無欠落タイムシフト継続（armed-idle）**: `targetBufferMs > 0` では `CatchupPacer` が初期バックログ送出完了後も武装状態を維持し、新規生成フレーム（`selectQueueKind = CATCHUP` の enqueue 経路）を同一フローゲート経由で 1.0x 継続供給する。`CATCHUP_DRAINED` は `targetBufferMs === 0` 時のみ発火する。`CATCHUP` の離脱は明示経路（`USER_INTERACTION` / `STREAM_RESET` / `BUFFER_HOLD` 生成再開時の世代進行 / バックログなしの `SESSION_ACTIVATED`）に限定する（仕様 03 §2.4 / AC-22〜AC-24）。
13. **タイムシフト移行の実行順序とヒステリシスリセット**: 遷移は effects を `[BROADCAST_STATE, START_CATCHUP_PACER]` の順序で宣言し先頭から順次実行する。`BROADCAST_STATE` が先に `STREAM_STATE CATCHUP` をブロードキャストし、続いて `START_CATCHUP_PACER` シェルが ① 当該プライマリへの映像・音声 `CONFIG` 再送（`sendCurrentConfigsToPrimary` 相当。クライアントは `RESET_PLAYBACK_PIPELINE` でデコーダ未構成になるため再配送フレームのデコードに CONFIG が必須）→ ② `resumePtsUs` キーフレームから再シーディングした `CatchupPacer` の送出開始 → ③ 当該ソケットの `SocketLiveHysteresis`（`droppingGop`）リセット（後続の `LIVE` 復帰への古いドロップ状態の残留防止）を実行する（仕様 03 §2.4 / AC-25）。
- 状態変更経路: ルート経由 / 遷移関数へのイベント投入のみ（bool フラグでの状態表現は不可）

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `StreamingState` / `StreamingEvent` / `StreamingEffect`（`shared/src/state/streaming-fsm.ts`） | `kind` / `streamEpoch` / `reason`・`atMs`・`targetBufferMs`・`resumePtsUs`・`delayMs` 等 | 全メンバー `readonly` の判別ユニオン。遷移関数は常に新インスタンスを返し構造等値で比較。生成済み状態の書き換え不可 |
| `EncodedMediaPacket`（`server/src/domains/encoder/ports.ts`） | `mediaType`, `flags`, `streamEpoch`, `ptsUs: bigint`, `payload: Uint8Array` | `readonly`。跨ドメイン不変スナップショット。旧世代は `isCurrentStreamEpoch` の値一致のみで選別 |
| `BufferedMediaEntry`（`server/src/domains/streaming/ports.ts`） | `mediaType`, `flags`, `streamEpoch`, `ptsUs`, `isKeyframe`, `frameBytes` | `frameBytes` は `encodeMediaFrame` 済み送信済み表現。リプレイ・リセットで再シリアライズしない |
| `LiveWatermarks` / `CatchupFlowProfile`（`shared/src/geometry/watermarks.ts`） | `highWaterBytes` / `lowWaterBytes`; `congested`, `effectiveWindowMs`, `socketGuardBytes`, `burstIntervalMs` | 純関数 `calculateLiveWatermarks` / `calculateCatchupFlowProfile` の決定論的戻り値。同一入力 → 同一値 |
| `RingBufferStats` / `CatchupDrainSample`（ring-buffer.ts / catchup-pacer.ts） | `entryCount`, `totalBytes`, `usageRatio`, `latestMediaPtsUs`, `oldestMediaPtsUs`; `renderedPtsUs`, `nowMs` | 観測用スナップショット。PTS は `bigint` µs で整数厳密 |
| `ClientBufferSnapshot`（streaming-controller.ts、プライベート） | `streamEpoch`, `videoBufferedMs`, `audioBufferedMs` | 世代タグ付き。`streamEpoch` 不一致時は読み捨て（AC-09） |
| `HoldExitReason`（`server/src/domains/power/ports.ts`） | `"DRAINED" \| "INTERACTION" \| "NEW_PRIMARY" \| "LIVE_FALLBACK" \| "RESET"` | 排他的文字列ユニオン。解除経緯の追加は型で強制 |

- 他コンテキストへ公開する DTO / イベント / Port（`shared/` の型または `architecture.md` §2.3 の契約に限定）:
  - 提供 Port: `StreamingControlPort`（app/coordinator 向け。`getState`, `dispatchEvent`, `ingestEncodedPacket`, `handlePrimaryFeedback`, `handleUserInteraction`, `completeInteractiveEpochReset`, `handleSessionActivated`, `handleStreamReset`, `handleSocketRemoved`, `buildPongPayload`, `broadcastServerStats`, `dispose` を含む）と `PowerStreamingPort`（`domains/power` 向け）。
  - 消費 Port（本コンテキストが要求側）: `StreamingLifecyclePort`（app/coordinator が実装し `PowerControllerPort.enterBufferHold` / `exitBufferHold` へ転送）、`SessionServicePort` / `SessionTransportPort`（`server/src/domains/session/ports.ts`）、`SettingsRepository`、`Clock`、`EncodedMediaPacket` 購読（`EncoderControlPort.subscribePackets` の購読自体は `container.ts` の配線）。
  - WS 送出（`shared/src/protocol` 経由の wire 契約）: メディアフレーム（`encodeMediaFrame`、Channel・`streamEpoch`・PTS ヘッダ）と制御フレーム `STREAM_STATE` / `BUFFER_HOLD` / `PONG` / `SERVER_STATS` / `BROWSER_STATUS`（`encodeServerControlFrame`）。

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約（Port 名 / DTO / イベント） | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| power（`domains/power`） | power → streaming（提供側として） | `PowerStreamingPort`: `clearBufferAndQueues()`, `broadcastPowerState(state, epoch)`, `onPowerActive(epoch)`, `onPowerSleep()`, `onPowerHoldEntered(atMs)`, `onPowerHoldExited(newEpoch, reason, atMs?)` | `PowerStreamingPort` 行（§2.3 行は 2 メソッドのみ記載。`onPower*` 4 メソッドの補記を本書で提案） |
| power（via app） | streaming → power（利用側として） | `StreamingLifecyclePort.requestBufferHold()` / `requestExitBufferHold("DRAINED" \| "INTERACTION" \| "LIVE_FALLBACK", atMs?)` / `requestInteractiveEpochReset(atMs)` → `coordinator` 経由で `PowerControllerPort.enterBufferHold()` / `exitBufferHold(reason, atMs?)` | 未記載 → §2.3 行の新設提案（§7 裁定 2 に関連） |
| encoder（`domains/encoder`） | encoder → streaming（データのみ。app 配線） | `EncodedMediaPacket` を `container.ts` の `encoder.subscribePackets` で `streaming.ingestEncodedPacket` へ fan-out。世代採番は `encoder.advanceEpochAndResetClock()`（呼び出しは coordinator saga） | 未記載（`PowerEncoderPort` 行は power ↔ encoder の契約。encoder → streaming のデータ契約は §3.5・§2.2-3 が根拠） |
| session（`domains/session`） | session → streaming | `SessionServicePort`: `getPrimaryAuthority()`, `getStreamingSecondaries()`, `getAllSessions()`, `getSession()`, `getPrimaryConfirmedPtsUs()`, `getPrimarySyncMetadata()`, `recordPrimaryFeedback(...)`, `clearPrimaryFeedback()`; 送出は `SessionTransportPort.sendBinary()` / `getBufferedAmount()` 経由 | 未記載 → §2.3 行の新設提案 |
| settings（`domains/settings`） | settings → streaming | `SettingsRepository`: `getCurrent().stream.videoBitrate` / `.targetBufferMs`, `subscribe()`（bitrate 変更で全 `SocketLiveHysteresis.updateBitrate`） | `SettingsRepository` 行（利用者列に streaming の追記を提案） |
| shared（状態・水位正典） | 参照のみ | `transitionStreamingState` + 純粋セレクタ（`architecture.md` §3.5 の遷移契約が正典）、`calculateLiveWatermarks` / `calculateBufferHoldOccupancy` / `calculateCatchupFlowProfile` / `calculateLiveLagMigrationThresholdMs` / `calculateServerRemainingBufferMs` / `encodeMediaFrame` / `encodeServerControlFrame` / `isCurrentStreamEpoch` | §2.3 表外（§3.5・§2.2-3・§2.2-7 が対応） |
| app/coordinator（`server/src/app`） | 双方向 | 入力: `StreamingControlPort` へ WS 由来コマンド。出力: `StreamingLifecyclePort` 実装 + `encoder.subscribePackets` fan-out 配線（`container.ts`）。coordinator は遷移条件を一切評価せず `isInputAllowed` / `getState()` のセレクタ照会のみ | §2.3 表外（app は配線層。§2.1 マトリクス `server/app` 行が根拠） |

## 7. 確定済み裁定（旧・未決事項。オーナー合意 2026-11-29）

1. **`resetDualEncoderPipeline()` saga の移管先**: app（`server/src/app`）の薄い saga として残留させる。encoder / streaming / session を跨ぐ実行順は配線層の責務であり、`domains/streaming` への `StreamResetService` 新設は行わない。「必ず V/A 両稼働で完了する」手順不変条件の正典は仕様 03 §2.5 のまま。coordinator に残る `PowerActionResult` 組立と `broadcastPowerState` 通知は薄いハンドラへ寄せる。
2. **single-flight（`inFlightHoldEnter` / `inFlightHoldExit` / `inFlightInteractiveReset`）の配置**: hold 進入・解除の single-flight は削除し、重複要求の単一化は `PowerService.enqueue()` の直列化キューが唯一所有する（二重直列化の廃止 = 旧資産同時削除規則に合致）。ドメイン不変条件は `PowerService` の単一遷移キューで担保する。一方 `requestInteractiveEpochReset` は `PowerService` を経由しないため、当該経路の single-flight（`inFlightInteractiveReset`）は app 層の薄いハンドラに残留させる。このガードがないと同時呼び出しでエンコーダ停止/起動が並行インターリーブし `streamEpoch` が二重進行する（削除対象を hold 進入・解除のみに限定。2026-11-29、AI レビュー #147 の実測による裁定 2 前提の範囲訂正）。
3. **`handleWsAuthMessage` の `preserveBufferHold` / `PrimaryConnectMode` 判定**: 今回 coordinator に残留させる（transport 配線と密着するため）。ドメイン裁定への移管は別案件とし、対象仕様書 §6 要確認事項へ記録する。
4. **`scheduleResize` / `enqueueResize` / `lastRawViewport` の分割**: 寸法ポリシー側（リサイズ デバウンス・maxSize 変更時の再アライン）は app（browser/settings 寄り）に残留、後段の clear + epoch advance + reconfigure + `handleStreamReset` は 1. と同一の app saga 経路へ集約する。`domains/streaming` 側へは新 Port を増やさない。

### Phase 5C（streaming-controller 分割）裁定（オーナー合意 2026-11-29）

5. **`MediaRingBuffer` / `CatchupPacer` の配置**: 現状維持で移動しない。`container.ts` が構築し `StreamingControllerDeps` 経由で注入される §4 の集約内エンティティのままとし、5C 分割はオーケストレーションコードのみを域内スライスへ移す。集約境界と Port 表面は不変。
6. **`socketHysteresis` Map と settings ビットレート購読の所有**: 域内内部モジュール `HysteresisRegistry` へ集約する。Map の所有、`settings.subscribe()` の登録・解除と `updateBitrate` fan-out は本モジュールのみが保持し、スライスは `ControllerCore.hysteresisFor` が公開する `getOrCreate` 経由でのみアクセスし、`resetAll` / `remove` / `dispose` は facade が固定順序で呼ぶ。§4 の集約内メンバー帰属は変わらない。
7. **`lastClientBuffers` の所有と読み口**: 域内 feedback スライス（`FeedbackTracker`。占有率評価 `evaluateBufferHoldOccupancy` も併せて担当）が唯一所有する。PONG 生成と CATCHUP 排水送出ゲートは epoch タグ付き単一スナップショット accessor（`ControllerCore.clientBufferSnapshot`）経由でのみ読み、クリアは facade による epoch 前進遷移・`clearBufferAndQueues`・`dispose` の固定順序経路に限定する。

### 無欠落タイムシフト継続裁定（Plan 005。オーナー合意 2026-12-06）

8. **無欠落タイムシフト単一モデル**: `targetBufferMs > 0` のプライマリはいかなる通信悪化経路においても「クライアント保持 ≤ `targetBufferMs` ＋ サーバーリングバッファ残量」の無欠落タイムシフトとして 1.0x 連続再生を継続する。ライブエッジへの復帰は明示経路（`USER_INTERACTION` / HUD LIVE タップ = `STREAM_RESET` / `BUFFER_HOLD` 生成再開時の世代進行 / 新規セッション参加）のみ。`targetBufferMs === 0`・`INTERACTIVE`・`SECONDARY_STREAMING` は従来どおりの低遅延 GOP スキップを維持する（不変条件 3・12・13。仕様 03 §2.2〜§2.4 / AC-23〜AC-26）。
9. **`CATCHUP_DRAINED` の意味縮小**: `B ≤ targetBufferMs` の `CATCHUP_DRAINED` 自動遷移（Plan 004 §2.2 および docs/domain/client-media.md §7 裁定 15）は本書の改訂により廃止し、同イベントは `targetBufferMs === 0` 時の低遅延合流専用とする。Plan 004 §2.3 却下案⑤（FLUSH 削除）の反論は「LIVE へ遷移したまま 14 枚収束する」場合のものであり、本裁定は「CATCHUP のまま accumulate 方針（破棄窓 = 目標 + 4,000 ms）で保持」するため抵触しない。
10. **実施順序・ヒステリシスリセットの必須化**: タイムシフト移行は ① ブロードキャスト → ② CONFIG 再送 → ③ pacer 送出の順序を保証し、当該ソケットの `droppingGop` をリセットする（不変条件 13）。

### エンドツーエンド実滞留検知とタイムシフト移行裁定（Plan 006。オーナー合意 2026-12-06）

11. **検知信号は `unconsumedLagMs` 単一 SSOT**: `max(0, (latestGeneratedPtsUs − primaryConfirmedPtsUs) / 1,000)` をエンドツーエンド実滞留の唯一信号とする（未消費占有率＝不変条件 6 と同一基準点）。クライアント側滞留は `clientBufferedMs <= unconsumedLagMs` が常時成立するため当該信号に包含され、第二信号（`clientBufferedMs`）は新設しない。`ws.bufferedAmount` 単独トリガーではトンネル／カーネルバッファ越しの実滞留を検知できないことが Phase 0 実測（2026-12-06・検証コンテナ・8 秒滞留で probe 全 LIVE・`SOCKET_CONGESTED` 0 件）で確定したため、ソケット高水位経路（不変条件 3）と並設する経路である。
12. **新イベント `STREAM_LAG_DETECTED`（`SOCKET_CONGESTED` 再利用・リネームとも却下）**: 閾値持続超過で `STREAM_LAG_DETECTED`（`targetBufferMs`・`resumePtsUs`）を投入し、`streamEpoch` を進めずに `CATCHUP` へ遷移する。移行経路は AC-25 と単一（不変条件 13 の順序・同一シェル）で、`resumePtsUs` 未知時のフォールバックは no-op 自己遷移のみ（`ENTER_LIVE_HYSTERESIS` は発火しない — ソケット水位固有の意味論ではない）。構造化ログの `streaming_transition.trigger` でソケット水位超過と E2E 実滞留超過を判別可能にする（仕様 08 §2.3）。
13. **検知ゲートはサーバー側 dispatch が唯一所有**: 閾値 `calculateLiveLagMigrationThresholdMs(targetBufferMs)`（`min(2000, max(800, round(targetBufferMs × 0.8)))`・`targetBufferMs <= 0` で無効・`BUFFER_HOLD` 発動時間未満を構造保証）、持続 `500 ms` デバウンス、フィードバック鮮度 `<= PROTOCOL_TIMING.primaryFeedbackMaxAgeMs`（5,000 ms）、低遅延 3 条件（`INTERACTIVE`・`SECONDARY_STREAMING`・`targetBufferMs === 0` では投入しない）はすべて `FeedbackTracker` の評価が所有する。遷移関数は同イベントを全状態で no-op 自己遷移として宣言するのみ（二重ゲート禁止。不変条件 1）。評価経路は `PLAYBACK_FEEDBACK` 受信時とメディア投入時の双方とし、双方向滞留でも確実に発火させる。
14. **滞留閾値は `BUFFER_HOLD` より先行する順序を構造保証**: 閾値は hold 発動時間（サーバー側残量上限 10 秒）未満を不変条件として保証し、「滞留蓄積 → タイムシフト移行 → 排水」の順序を維持する。`BUFFER_HOLD` は最終安全網として温存する（不変条件 6・12）。閾値・持続値の暫定記録は仕様 03 §6、境界値計算と実機キャリブレーション手順は docs/plans/006-tunnel-aware-lossless-buffering.md §4・§8。
