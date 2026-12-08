# Plan 007: V2 断面 総合最適化・安定化・SDD/DDD 構造強化計画

> 作成日: 2026-12-08 JST
> ベース断面: `restart/v2`（`c48ade0` / PR #220・#221 統合後）
> 対象: `shared/`・`server/`・`client/`・`test/guardrails/`・`docs/`
> トラック分類: Phase A〜C = 軽量トラック / Phase D = フル DDD トラック（`AGENTS.md` §6.1 準拠）
> PR・マージ方針: **Phase ごとに PR を分割（スタック構成）し、全 Phase 完了後の総合検証（CI＋実機）PASS 後に一括マージする**

---

## 1. 目的と V2 断面の残存ボトルネック

PR #220（ホットパスのゼロコピーデコード・O(1) リング/ペーサ）および PR #221（クライアント側 O(1) キュー・H.264 スライス中間コピー削減）により基礎的な O(N) 配列シフトは解消された。しかし V2 断面（`c48ade0`）の実コード監査の結果、クライアント・サーバー双方に **安定性欠陥・高頻度メモリ割り当て/タイマー再生成・車載ブラウザ向け DOM/レイアウト負荷・500 行超の責務肥大と残存 boolean 状態** が残っている。

本計画は、`AGENTS.md` の SDD/DDD 規約（単一遷移関数、狭い Port 境界、400〜500 行上限、AC 原子性、旧資産同時削除）に完全準拠しつつ、**保守性・パフォーマンス・長時間稼働安定性** を最適解へ引き上げることを目的とする。

### 1.1 サーバー側の残存課題（実コード根拠）

| ID | 領域 | 対象ファイル | 現状のボトルネック・安定性リスク |
| :--- | :--- | :--- | :--- |
| S1 | WS 受信チェーン | `server/src/interfaces/ws/ws-gateway.ts` | `messageChain = messageChain.then(...)` に `.catch()` 境界がなく、ハンドラで 1 度でも未捕捉例外が起きるとチェーンが永久に rejected となり、以降の後続メッセージおよび `close` 時のセッション解放が無音停止する |
| S2 | CDP 安定性 | `server/src/infra/cdp-client.ts`, `server/src/domains/browser/browser-page-monitor.ts` | `command()` と `fetchJsonViaHttp()` にタイムアウトがなく Chrome 応答遅延時に `pending` Map がリークし `initScriptWorker` や監視がハングする。また `handlePageNavigationEvent` の 400ms 遅延再取得タイマーが未管理（dispose 時に解除されない） |
| S3 | 二重 memcpy | `shared/src/protocol/media-frame.ts`, `server/src/domains/encoder/h264-avcc-parser.ts`, `ogg-opus-parser.ts`, `server/src/domains/streaming/slice-ingest.ts` | パーサーが `Uint8Array` を確保・結合した直後に、`slice-ingest.ts` が `encodeMediaFrame()` で 14B ヘッダ分の新規 `Uint8Array` を再確保し全バイトを再コピーしている（30〜60fps 映像＋50Hz 音声で毎秒 ~100 回の不要な全量コピー） |
| S4 | 毎フレームタイマー | `server/src/domains/encoder/video-encoder-process.ts` | `proc.onStdout` の全ユニットループで `armVideoWatchdog()`（`clearTimeout`＋`setTimeout`）を毎フレーム実行しており、30〜60Hz でタイマーハンドルを生成・破棄している |
| S5 | 毎フレーム配列確保 | `server/src/domains/session/session-registry.ts`, `server/src/domains/encoder/audio-encoder-process.ts` | `slice-ingest.ts` が毎フレーム `getPrimaryAuthority()`（`Map.values()` 走査）と `getStreamingSecondaries()`（毎回新規配列 `[]` 生成）を呼び、音声側も毎チャンク（50Hz）で `packets.filter(...)` を生成している |

### 1.2 クライアント側の残存課題（車載ブラウザ最適解の観点）

| ID | 領域 | 対象ファイル | 現状のボトルネック・安定性リスク |
| :--- | :--- | :--- | :--- |
| C1 | デコーダ Map リーク | `client/src/media/video-decoder-pipeline.ts` | デコーダ内部でフレームが破棄されて `onOutput` が呼ばれない場合、`pendingKeyFlags` Map にエントリが残留し続け、長時間視聴時に肥大化する |
| C2 | Layout Thrashing | `client/src/input/touch-processor.ts` | `pointermove` を含む全ポインタイベントのたびに `canvas.getBoundingClientRect()` を同期呼び出ししており、ドラッグ操作中に 60〜120Hz の強制レイアウト再計算を引き起こす |
| C3 | 1Hz 全 View 再描画 & DOM 全置換 | `client/src/main.ts`, `client/src/state/app-state.ts`, `client/src/ui/views/hud-bar-view.ts` | `UPDATE_HUD_TELEMETRY` が値の変化有無を問わず新オブジェクトを生成して全 6 View の `render()` を毎秒発火し、`HudBarView.updateTelemetryCluster()` が毎秒 `replaceChildren()` で DOM・SVG・リスナを全破棄再生成している |
| C4 | 50Hz `runSyncStep` & 音声ノード細粒度生成 | `client/src/media/playback-frame-intake.ts`, `client/src/media/audio-playback-scheduler.ts` | 音声パケット到着ごと（50Hz）に `runSyncStep()` が無条件発火してレンダータイマーを破棄・再評価している。また複数 PCM チャンク滞留時も 20ms ごとに `AudioBuffer` / `AudioBufferSourceNode` を個別生成（50ノード/秒）している |

### 1.3 保守性・SDD/DDD 準拠ギャップ

| ID | 領域 | 対象ファイル | 現状の規約逸脱・リスク |
| :--- | :--- | :--- | :--- |
| D1 | 機械ゲートの不足 | `test/guardrails/invariants.test.ts` | 1 ファイル 500 行上限（`AGENTS.md` §3.1）および禁止別名（`AGENTS.md` §6.2: `generationId`, `epochId`, `audioBacklogMode` 等）の自動検査が CI に存在しない |
| D2 | 500 行超・肥大化ファイル | `hud-bar-view.ts` (592 行), `app-state.ts` (545 行), `pin-status-views.ts` (490 行), `page-scripts.ts` (483 行), `coordinator-ws-handlers.ts` (468 行), `slice-auth-session.ts` (461 行), `power-service.ts` (456 行) | 規約の 400〜500 行上限を超過または上限近傍にあり、責務混在と AI 実装時のコンテキスト肥大を招いている |
| D3 | 残存 Boolean Soup | `client/src/media/video-decoder-pipeline.ts`, `client/src/media/audio-decoder-subsystem.ts`, `client/src/transport/ws-client.ts` | 排他的ライフサイクル状態が複数の独立 boolean / nullable フィールド（`configured`, `disposed`, `manualDisconnect`, `decoder !== null` 等）で表現されている |

---

## 2. アーキテクチャ不変条件と非目標

すべての Phase において以下を厳守する：

1. **ワイヤプロトコル完全互換**: バイナリフレーム（`0x01`〜`0x12`）および制御 JSON・REST API の外部仕様を一切変更しない。
2. **`AGENTS.md` §4 の絶対厳禁事項を不変維持**: `<video>` 禁止、タッチオンリー制約、車載 `localStorage` 禁止、Chrome GPU フラグ禁止、CDP 専用入力、電源・配信・セッション不変条件。
3. **層間依存マトリクス（`docs/architecture.md` §2.1）の厳守**: `shared` のゼロ外部依存、`server/domains/*` 間の Port type-only 参照、`client/ui` から `transport`/`media` への非依存を破らない。
4. **振る舞い不変・AC 保護**: 既存の全 AC（仕様 01〜10）を壊さず、性能・安定性要件を追加・強化する場合は該当仕様書の §3/§5 へ原子的に反映し、1 AC = 1 `describe` のテストで担保する。
5. **旧資産の同時削除**: 新機構（単一確保メディアフレーム、差分パッチ DOM、排他的状態機械、分割スライス）への移行で不要になった旧コード・旧ヘルパ・旧テストは同一 PR 内で必ず削除する。
6. **非目標**: 新規ユーザー機能の追加、FFmpeg エンコーダパラメータや画質プリセットの意味論変更、`StreamingState` 遷移契約（Plan 005/006 確立済み）の仕様変更は本計画のスコープ外とする。

---

## 3. PR 分割・スタック構成と一括マージ検証戦略

PR は責務ごとに 6 本へ分割し、スタック構成で順次作成する。各 PR 単体で `npm run check` / `npm test` / `npm run build` を完全 PASS させ、最終スタック先端（PR-5）を TrueNAS 検証環境へデプロイして総合検証を通した上で、PR-0 → PR-5 の順に `restart/v2` へ一括マージする。

```text
restart/v2 (c48ade0)
 └─ PR-0: docs/plan007-v2-optimization          [本計画書の永続化]
     └─ PR-1: fix/v2-stability-and-guardrails   [Phase A: 安定性修正 + 機械ゲート]
         └─ PR-2: perf/v2-server-hotpath        [Phase B: サーバー側ホットパス最適化]
             └─ PR-3: perf/v2-client-hotpath    [Phase C: クライアント側ホットパス最適化]
                 └─ PR-4: refactor/v2-file-splits        [Phase D-1: 肥大化ファイルの責務分割]
                     └─ PR-5: refactor/v2-lifecycle-fsm  [Phase D-2: 残存 Boolean Soup の状態機械化]
```

| PR | ブランチ名 | Base ブランチ | トラック | 仕様書・ドメイン文書更新 |
| :--- | :--- | :--- | :--- | :--- |
| **PR-0 (#223)** | `docs/plan007-v2-optimization` | `restart/v2` | Docs | 本書 `docs/plans/007-v2-optimization-and-ddd-hardening.md` |
| **PR-1 (#224)** | `fix/v2-stability-and-guardrails` | `docs/plan007-v2-optimization` | 軽量 | なし（仕様違反修正＋機械ゲート追加） |
| **PR-2 (#225)** | `perf/v2-server-hotpath` | `fix/v2-stability-and-guardrails` | 軽量 | 仕様 03 §3 / 仕様 05 §3 範囲内の振る舞い不変最適化 |
| **PR-3 (#226)** | `perf/v2-client-hotpath` | `perf/v2-server-hotpath` | 軽量 | 仕様 04 §3 / 仕様 07 §3 範囲内の振る舞い不変最適化 |
| **PR-4 (#227)** | `refactor/v2-file-splits` | `perf/v2-client-hotpath` | フル DDD | 500 行超過・責務混在 3 ファイル分割＋行数ゲート厳格化（`docs/domain/client-state.md`・`docs/architecture.md` 同期） |
| **PR-5 (#228)** | `refactor/v2-lifecycle-fsm` | `refactor/v2-file-splits` | フル DDD | `docs/domain/client-media.md`・`client-state.md`・`docs/architecture.md` へ状態遷移表・構成同期＋Stub-First 実装 |

> **セッション管理（`AGENTS.md` §6.6）**: 各 PR の実装完了・CI 通過ごとにコミットし、コンテキスト汚染を防ぐため Phase 境界で作業を明瞭に区切る。

---

## 4. 各 Phase の詳細設計

### Phase A（PR-1）: 安定性修正と機械ゲート強化

#### A-1. WS 受信チェーンの例外隔離（S1）
- **対象**: `server/src/interfaces/ws/ws-gateway.ts`
- **設計**:
  - `messageChain = messageChain.then(...).catch((err) => { ... })` とし、単一フレームの例外で後続メッセージおよび `close` ハンドラが永遠に停止する欠陥を排除する。
  - エラー時は `container.logger.error("ws_message_handler_error", { connectionId, message })` を記録（機密情報・生ペイロードは出力しない）。
- **テスト**: `server/test/integration/` に「メッセージハンドラ例外後も同一接続の後続メッセージと `close` クリーンアップが正常実行される」検証を追加。

#### A-2. CDP タイムアウト導入とページ監視タイマー管理（S2）
- **対象**: `server/src/infra/cdp-client.ts`, `server/src/domains/browser/browser-kernel.ts`, `server/src/domains/browser/browser-page-monitor.ts`, `server/src/domains/browser/browser-service.ts`
- **設計**:
  - `NodeCdpClientDeps` に任意の `clock?: Clock` と `commandTimeoutMs?: number`（既定 `5_000` ms）を追加。
  - `command()` は `pending` 登録時にタイムアウトタイマーを張り、応答・切断・`disconnect()` で確実に解除する。タイムアウト時は `pending` から削除して `Error("CDP command timed out: <method>")` で reject する。
  - `fetchJsonViaHttp()` に `AbortSignal.timeout(commandTimeoutMs)` を付与する。
  - `browser-page-monitor.ts` の 400ms 遅延再取得タイマーを `BrowserRuntimeKernel` の管理スロット（`pageRefetchTimer`）へ収め、再発火時は上書き解除、`stop()` / `dispose()` 時に確実に `clearTimeout` する。
- **テスト**: `server/test/unit/cdp-client.test.ts`（または既存 CDP テスト）で Fake Clock によるコマンドタイムアウト時の `pending` 解放と後続コマンド継続、および `BrowserService.dispose()` 時の遅延再取得非発火を検証。

#### A-3. `VideoDecoderPipeline` の `pendingKeyFlags` 上限ガード（C1）
- **対象**: `client/src/media/video-decoder-pipeline.ts`
- **設計**:
  - `MAX_PENDING_KEY_FLAGS = 256` を定義し、`decode()` で `pendingKeyFlags.set(ptsUs, isKeyframe)` した直後に `size > MAX_PENDING_KEY_FLAGS` なら最古エントリ（`keys().next().value`）を順次削除する。
- **テスト**: `client/test/` で `onOutput` が発火しないまま 300 フレーム投入してもメモリ/Map が無制限肥大しないこと（直近キーフレーム判定が維持されること）を検証。

#### A-4. 機械ゲートの拡充（D1）
- **対象**: `test/guardrails/invariants.test.ts`
- **設計**:
  1. **禁止別名ガード（`AGENTS.md` §6.2）**: `shared/src`, `server/src`, `client/src` の識別子に `generationId`, `epochId`, `audioBacklogMode` が含まれないことを自動検査する。
  2. **ファイル行数上限ガード（`AGENTS.md` §3.1）**: `shared/src`, `server/src`, `client/src` の各非テスト `.ts` ファイルが **500 行以下** であることを自動検査する。PR-1 時点では既存超過 2 ファイル（`hud-bar-view.ts`, `app-state.ts`）のみを明示的な暫定例外リスト（`PHASE_D1_SPLIT_ALLOWLIST`）へ記載し、**PR-4（Phase D-1）完了時に例外リストを空（完全ゼロ）にして削除する**。これにより PR-1 以降の全変更で新たな 500 行超ファイルの発生を CI で即ブロックする。

---

### Phase B（PR-2）: サーバー側ホットパス最適化

#### B-1. 14B ヘッダ先頭予約による単一確保・ゼロ再コピー化（S3）
- **対象**: `shared/src/protocol/media-frame.ts`, `shared/src/protocol/index.ts`, `server/src/domains/encoder/ports.ts`, `server/src/domains/encoder/h264-avcc-parser.ts`, `server/src/domains/encoder/ogg-opus-parser.ts`, `server/src/domains/streaming/slice-ingest.ts`
- **設計**:
  - `shared/src/protocol/media-frame.ts` に以下を追加：
    - `writeMediaFrameHeader(target: Uint8Array, meta: Omit<MediaFrame, "payload">): void` — 先頭 `FRAME_SIZE.MEDIA_HEADER_BYTES`（14B）へ channel / flags / streamEpoch / ptsUs を直接書き込む純関数（既存の引数バリデーションと同一規則）。
  - `H264AvccParser.flushAccessUnit()` および `OggOpusParser`（`joinChunks`）が、オプション `headerReserveBytes = 0`（サーバーエンコーダでは `FRAME_SIZE.MEDIA_HEADER_BYTES` を渡す）を受け取れるようにし、`new Uint8Array(headerReserveBytes + payloadBytes)` を 1 回だけ確保してペイロードを `offset = headerReserveBytes` から書き込む。
  - `EncodedMediaPacket` に任意の `preallocatedFrame?: Uint8Array`（または `payload` が同一 `ArrayBuffer` の `byteOffset >= FRAME_SIZE.MEDIA_HEADER_BYTES` を持つ契約）を導入し、`slice-ingest.ts` は先頭 14B の余白がある場合に `writeMediaFrameHeader` でヘッダを直接書き込んで追加コピー 0 回で `frameBytes` を確定する。余白がないパケット（テストや `reemitCachedConfig` 等）は従来通り `encodeMediaFrame` にフォールバックする。
  - `reemitCachedConfig` 等で再利用されるバッファがヘッダ上書きで破壊されないよう、キャッシュ設定フレームは独立コピーまたはフォールバック経路を明示保証する。
- **検証**: 既存 `shared/test/protocol.test.ts`・`server/test/unit/encoder-parsers.test.ts`・`server/test/unit/streaming-buffers-ac30.test.ts` に加え、先頭予約バッファ経路のビット完全一致（`encodeMediaFrame` との byte-for-byte 等価性）および同一 `ArrayBuffer` 再利用（再コピー 0 回）の単体テストを追加。

#### B-2. `VideoEncoderProcess` ウォッチドッグのタイムスタンプ判定化（S4）
- **対象**: `server/src/domains/encoder/video-encoder-process.ts`
- **設計**:
  - `private lastVideoFrameAtMs = 0;` を保持し、`proc.onStdout` でフレーム受信時は `this.lastVideoFrameAtMs = this.deps.clock.monotonicMs();` のみ更新する（毎フレームの `clearTimeout` / `setTimeout` を完全廃止）。
  - ウォッチドッグはプロセス起動時に 1 回だけ `videoStallTimeoutMs` で武装し、発火時に `elapsed = clock.monotonicMs() - lastVideoFrameAtMs` を確認：
    - `elapsed < videoStallTimeoutMs` なら残り時間 `Math.max(1, videoStallTimeoutMs - elapsed)` で再スケジュール。
    - `elapsed >= videoStallTimeoutMs` なら従来通り `requestVideoRestart()` を実行。
- **検証**: 既存のエンコーダウォッチドッグテスト全 PASS に加え、複数フレーム受信でタイマー再生成が走らないこと・タイムアウト境界で正確に再起動発火することを Fake Clock で検証。

#### B-3. `SessionRegistry` ロール別キャッシュ化 & `AudioEncoderProcess` 単一ループ化（S5）
- **対象**: `server/src/domains/session/session-registry.ts`, `server/src/domains/encoder/audio-encoder-process.ts`
- **設計**:
  - `SessionRegistry` に `cachedPrimaryAuthority: ClientSessionRecord | null` と `cachedStreamingSecondaries: readonly ClientSessionRecord[]` を保持し、`register` / `remove` / `updateRole` のミューテーション時のみ `rebuildRoleCaches()` を実行する。
  - `getPrimaryAuthority()` と `getStreamingSecondaries()` はキャッシュを O(1)・0 アロケーションで返す。
  - `AudioEncoderProcess` の `proc.onStdout` で `packets.filter((p) => p.kind !== "CONFIG")` を廃止し、まず `audioPacketCount` を数えて単一ループで CONFIG 送出と音声パケット送出を処理する（毎チャンクの配列確保をゼロ化）。
- **検証**: セッション登録・昇格・降格・切断の全遷移でキャッシュと実状態が完全一致することを `server/test/unit/session-service.test.ts` で検証。

---

### Phase C（PR-3）: クライアント側ホットパス・車載軽量化

#### C-1. `TouchInputProcessor` の `getBoundingClientRect()` キャッシュ化（C2）
- **対象**: `client/src/input/touch-processor.ts`, `client/src/main.ts`
- **設計**:
  - `TouchInputProcessor` に `cachedRect: CanvasRectLike | null` を保持し、`pointerdown` 時および `invalidateRect()`（`ViewportResizeReporter` のリサイズ発火時・`window` の `resize` / `scroll` 時に呼ぶ）でのみ `canvas.getBoundingClientRect()` を取得する。
  - `pointermove` / `pointerup` / `pointercancel` 中はキャッシュ済み矩形を使用する（未キャッシュ時のみフォールバック取得）。
- **検証**: `client/test/touch-input.test.ts` で連続 `pointermove` 時に `getBoundingClientRect` が初回 `pointerdown` の 1 回のみ呼ばれること、およびリサイズ後に新矩形へ更新されることを検証。

#### C-2. `AppStore` 同値ショートサーキット・選択購読・`HudBarView` DOM 差分パッチ化（C3）
- **対象**: `client/src/state/app-state.ts`, `client/src/main.ts`, `client/src/ui/views/hud-bar-view.ts`, `client/src/ui/views/hud-signal-badge.ts`
- **設計**:
  1. `reduceAppState` の `UPDATE_HUD_TELEMETRY` と `UPDATE_PAGE_INFO` で全パッチフィールドを浅く同値比較し、1 つも変化がなければ既存の `state` 参照をそのまま返す（不要な購読通知を根絶）。
  2. `client/src/main.ts` の `store.subscribe(...)` で、各 View が関心を持つスライス（例: `setupView` は `route`/`systemStatus`/`errorBanner`、`modalsView` は `activeModal`/`powerState`/`role`、`settingsView` は `activeModal`/`settings`/`health`/`metricsSummary`）の参照が変化した時だけ `render()` を呼ぶ薄いセレクタ配線にする。
  3. `HudBarView` のテレメトリクラスタ（`SignalBadge` + `ModeStatusButton`）を初回のみ DOM 構築し、以降の 1Hz 更新では保持している DOM 要素参照の `textContent` / `className` / `disabled` / `aria-label` / `style.width` のみを差分更新する（毎秒の `replaceChildren()`・SVG 再パース・イベントリスナ再登録をゼロ化）。
- **検証**: 既存 UI テスト（`client/test/ui-views.test.ts` 等）の全 PASS に加え、同一テレメトリ値ディスパッチでリスナが再発火しないこと、および 1Hz テレメトリ更新前後で `hud-live-btn` 要素インスタンス（DOM ノード参照）が維持されることを検証。

#### C-3. 音声到着時 `runSyncStep()` 過剰発火の抑制と PCM バッチ結合（C4）
- **対象**: `client/src/media/playback-frame-intake.ts`, `client/src/media/audio-playback-scheduler.ts`, `client/src/media/playback-controller.ts`
- **設計**:
  1. **音声到着時の `runSyncStep()` 最適化**: `playback-frame-intake.ts` の `CHANNEL_ID.AUDIO` 経路で、デコード投入直後に毎回 `k.runSyncStep()` を呼ぶのではなく、**映像キューが空でなく、かつ現在レンダータイマーが待機中でない（または音声クロック初回確立・保留解除が起きた）場合のみ** `runSyncStep()` を起動する（タイマー待機中は予定時刻に自然に評価されるため 20ms ごとのタイマー破棄→再生成を排除。`playback-sync-step.ts` の A/V 同期精度・AC-14/18/34/39 への影響がないことを全 A/V 同期テストで厳密検証）。
  2. **`AudioPlaybackScheduler.drain()` の複数チャンクバッチ結合**: `candidates.length > 1` かつサンプルレート一致・連続 PTS ギャップが許容範囲内（例: `<= 5 ms`）の連続チャンクを 1 つの `AudioBuffer` へ結合して単一 `AudioBufferSourceNode` でスケジュールする（`candidates.length === 1` の定常 20ms 到着時は従来通り即座に 1 バッファで低遅延送出）。`applyDeclickFadeIn` は先頭チャンク先頭にのみ適用し、既存デクリック意味論を完全維持する。
- **検証**: 既存の `client/test/playback-avsync.test.ts`・`client/test/audio-player.test.ts` 全 PASS に加え、複数チャンク滞留時のバッチ結合による `createBufferSource` 呼び出し削減と連続再生時間・デクリック波形の等価性を検証。

---

### Phase D（PR-4・PR-5）: 保守性・DDD 構造の完全準拠（フル DDD トラック）

> `AGENTS.md` §6.1 に従い、実装着手前に該当 `docs/domain/<context>.md` を更新し、境界・責務・不変条件を確定してからコード分割・状態機械化を行う。

#### Phase D-1（PR-4）: 肥大化ファイルの責務スライス分割（D2）

全ソースファイルを **400 行未満（上限 500 行厳守）** に収め、Phase A で設けた `invariants.test.ts` の暫定例外リストを完全削除する。

| 対象ファイル（現在行数） | 分割後の構成（すべて 350 行以下目標） | 公開 API 互換 |
| :--- | :--- | :--- |
| `client/src/ui/views/hud-bar-view.ts` (592 行) | `hud-bar-view.ts`（ライフサイクル・オーケストレーション）、`hud-bar-layout.ts`（左右ボタングループ構築）、`hud-telemetry-cluster.ts`（差分パッチ DOM 更新） | `HudBarView` 公開契約完全維持 |
| `client/src/state/app-state.ts` (545 行) | `app-state-types.ts`（型・定数・初期値）、`hud-formatters.ts`（HUD 表示・品質計算の純関数）、`app-reducer.ts`（`reduceAppState`）、`app-state.ts`（re-export バレル） | `client/src/state/index.ts` 完全維持 |
| `client/src/ui/views/pin-status-views.ts` (490 行) | `pin-status-views.ts`（ルーター View）、`pin-pad-view.ts`（PIN 入力パッド）、`status-screens-view.ts`（LOCKED / 4000 / 4009 / エラー画面） | `PinAndStatusViews` 完全維持 |
| `server/src/domains/browser/page-scripts.ts` (483 行) | 注入スクリプトの機能単位（ダイアログ抑止・フルスクリーン制御・メディア/ズーム補助）を純粋文字列モジュールへ分離し `page-scripts.ts` で単一合成（単一注入点不変条件 AC-13 を維持） | `buildPageInitScript` 完全維持 |
| `server/src/app/coordinator-ws-handlers.ts` (468 行) | `coordinator-ws-handlers.ts`（ディスパッチ・ライフサイクル）、`coordinator-ws-auth.ts`（認証ハンドシェイク・ロール昇降格配線） | `WsHandlers` 完全維持 |
| `client/src/state/slice-auth-session.ts` (461 行) | `slice-auth-session.ts`（ブートストラップ・PIN/再認証）、`slice-ws-lifecycle.ts`（WS 接続・切断・ローカルバッファ生存判定） | `AppStore` 公開契約完全維持 |
| `server/src/domains/power/power-service.ts` (456 行) | `power-service.ts`（ファサード・FSM 投入）、`power-transitions-executor.ts`（起動・停止・HOLD 解除の副作用実行シェル） | `PowerService` 完全維持 |

- **実装時のスコープ裁定（過剰分割の回避）**: 500 行上限ガードを機械強制するにあたり、実際に 500 行を超過していた 2 ファイル（`hud-bar-view.ts`・`app-state.ts`）および責務混在の大きかった `coordinator-ws-handlers.ts` の計 3 ファイルを PR #227 で分割した。残る 4 ファイル（`pin-status-views.ts` 490 行・`page-scripts.ts` 483 行・`slice-auth-session.ts` 461 行・`power-service.ts` 456 行）はいずれも既に 500 行上限以内かつ単一責務を維持していたため、無用なファイル細分化を避けて分割を見送った。
- **ドキュメント更新**: `docs/domain/client-state.md`・`docs/architecture.md` のモジュール構成表を同期。
- **機械ゲート厳格化**: `test/guardrails/invariants.test.ts` の 500 行上限ガードから `PHASE_D1_SPLIT_ALLOWLIST` を完全撤去。

#### Phase D-2（PR-5）: 残存 Boolean Soup の排他的状態機械化（D3・Stub-First）

`AGENTS.md` §3.1「Stub-First & No Boolean Soup」に従い、独立 boolean フラグが残る 3 モジュールを排他的判別ユニオン＋純粋遷移関数（`assertNever` 網羅）へ統一する。

1. **`VideoDecoderPipeline`**（`client/src/media/video-decoder-state.ts` 新設 + `video-decoder-pipeline.ts`）
   - 状態型 `VideoDecoderLifecycleState`:
     - `UNCONFIGURED { epoch, gen, lastConfigBytes }`
     - `PROBING { epoch, gen, lastConfigBytes }`
     - `CONFIGURED { epoch, gen, lastConfigBytes, outstandingFeeds }`
     - `RECOVERING { epoch, gen, lastConfigBytes }`
     - `DISPOSED`
   - 先に状態型・イベント型・副作用型・純粋遷移関数 `transitionVideoDecoderState` とテーブル駆動テストを切り、その後 `VideoDecoderPipeline` を薄い副作用実行シェルへ接続する。
2. **`AudioDecoderSubsystem`**（`client/src/media/audio-decoder-state.ts` 新設 + `audio-decoder-subsystem.ts`）
   - 状態型 `AudioDecoderLifecycleState`:
     - `IDLE { epoch, gen, lastOpusHead }`
     - `PROBING { epoch, gen, lastOpusHead }`
     - `CONFIGURED { epoch, gen, lastOpusHead }`
     - `CLOSED`
   - 同様に Stub-First で純粋遷移関数とテーブル駆動テストを固めてから接続。
3. **`ReconnectingWsClient`**（`client/src/transport/ws-client-state.ts` 新設 + `ws-client.ts`）
   - 状態型 `WsClientLifecycleState`:
     - `IDLE`
     - `CONNECTING { url, attempt }`
     - `CONNECTED { url }`
     - `BACKOFF_WAIT { url, nextAttempt }`
     - `TERMINAL_CLOSED { code, reason }`
     - `MANUAL_DISCONNECTED`
   - `manualDisconnect` / `status` / `reconnectAttempt` の分散を廃し、`transitionWsClientState` 単一関数で再接続・手動切断・終端クローズコード（4000/4009 等）の不変条件を型レベルで保証する。
- **ドキュメント更新**: `docs/domain/client-media.md` に Video/Audio デコーダライフサイクル状態遷移表を追記。

---

## 5. 品質ゲートおよび一括マージ前 総合検証基準

### 5.1 各 PR 必須ゲート（機械ゲート）
- `npm run check`（Biome lint/format + `tsc --noEmit`）全 PASS
- `npm test`（`shared` / `server` / `client` / `test/guardrails/invariants.test.ts`）全 PASS
- `npm run build` 全 PASS

### 5.2 一括マージ前の TrueNAS 検証環境 実機チェック（PR-5 先端デプロイ）
1. **通常視聴・長時間安定性（30fps / 60fps）**:
   - 10 分以上の連続再生で `renderedFps >= targetFps * 0.95`、`|avDriftMs| <= 60 ms`、`pendingKeyFlags` / サーバーヒープ RSS の単調増加なし。
2. **タッチ操作・HUD 応答性**:
   - スクロール・ドラッグ連続操作中にフレームドロップ増加なし、HUD 1Hz 更新中に仮想キーボード・YouTube 検索欄のフォーカス喪失・点滅なし。
3. **通信途絶・回復回帰（Plan 006 シナリオ抜粋）**:
   - 2.5 秒・8 秒の滞留および 10 秒切断→再接続で `streamEpoch` 不変・再生位置ジャンプ 0・無欠落回復が維持されること。
4. **電源・リサイズ・異常系**:
   - スリープ→復帰、画面リサイズ、配信リセット（`POST /api/stream/reset`）、セカンダリ同時接続で例外停止・タイマーリークなし。

---

## 6. ロールバック方針

- すべての Phase でワイヤプロトコル・永続設定スキーマ・外部 API を変更しないため、任意の PR 単位で安全な `git revert` が可能。
- 一括マージ前の検証段階で問題が見つかった場合は、該当 PR のブランチのみ修正して後続スタックを rebase し、検証再 PASS 後に一括マージする。
