# Plan 005: 無欠落タイムシフト単一モデル（LIVE 輻輳移行・CATCHUP 非破棄継続・LIVE 受理幅 coverage）

> トラック: フル DDD（AGENTS.md §6.1。`shared`・`server/streaming`・`client/media` の 3 コンテキスト跨ぎかつ `StreamingState` 遷移意味論変更のため `docs/domain/` 更新・本書・先行仕様 PR が必須）。
> 設計相談: 提案書 `005-lossless-jitter-recovery-design.md`（リポジトリ外ドラフト → オーナー提示）。オーナー合意 2026-12-06（D-1〜D-6 全推奨案承認 + 追加要件 3 点）。
> 先行仕様: 本 PR（仕様 03 §2.2〜§2.4・AC-11/AC-02 改訂 + AC-23〜AC-26 新設、仕様 04 §2.1/§2.3 改訂 + AC-21 改訂 + AC-32 新設、AGENTS.md §4-8、architecture.md §3.5、docs/domain 2 件）。実装 PR は本文に `Refs <本 PR 番号>` を記載する。

---

## 1. 目的と根本原因（一次確認済み、file:line 実測根拠）

PR #203〜#205（LIVE デッドゾーン是正）反映後に観測された 2 つの不具合の根本原因。

### 1.1 不具合 A: 2〜3 秒の通信悪化→復旧後の FPS 低下・ガクガク映像（音声はスムーズ）

- **構造矛盾**: 音声保持（`AudioPcmQueue` 上限 45 秒、underrun しなければ剪定不発火）に対し、映像 LIVE 総保持幅が `liveQueue` スロット 16 枚 + `PreDecodePacketQueue` 14 枚 = 30 枚（30 fps で 1,000 ms、60 fps で 36 枚 = 600 ms）しかなく、`reAnchorThresholdMs`（1,500 ms、`client/src/media/sync-clock.ts:40`）より狭い。
- **発振機構**: 復旧バーストで映像が音声より保持幅超先行して `WAIT` に入ると、待機中に両層が満杯。`limitFrames`（14/20 枚）< 1 GOP（60/120 枚）のため `firstKeyBoundaryIndex` が `-1` となり、`decideLiveIntake`（`client/src/media/pre-decode-policy.ts:90-99`）が受理ゲートを閉じ次のキーフレームまで GOP 後半を全破棄。保持枚数を描画し終えた直後に映像穴が開き、次キーフレームで PTS 前方ジャンプ → ドリフト再拡大 → 再飽和という **1 GOP 周期（2 秒）の自励発振**。
- **音声への波及なし**: 音声は underrun しないため 1.0x スムーズ継続（観測と一致: 「BUF ≈ 2 秒で音声は途切れない」）。

### 1.2 不具合 B: 10 秒の通信悪化→復旧時の BUF 破棄・再生位置ジャンプ

- **経路 A（WS 再接続・CATCHUP）**: `CatchupPacer.pump()` 空 → `finishDrain` → `onDrained` → `CATCHUP_DRAINED`（`server/src/domains/streaming/slice-join-catchup.ts:184`）→ FSM `CATCHUP + CATCHUP_DRAINED → LIVE + FLUSH_CATCHUP_QUEUE`（`shared/src/state/streaming-fsm-transition.ts:239-243`）→ クライアント live-jump flush（`client/src/media/playback-streaming-shell.ts:78-114`）。10 秒分を一気に流れ込んできた保持バッファを全破棄してライブ端へジャンプする。これは Plan 004 §2.2 で裁定された仕様挙動であり、**仕様自体の改定**が必要。
- **経路 B（WS 未切断・LIVE 固定）**: 仕様 03 §2.3（旧 AC-11）により LIVE 輻輳では `CATCHUP` 非遷移。`SocketLiveHysteresis` が高水位超過で映像 GOP を破棄し続け、クライアントも `live_bound` 14 枚上限で保持できず、回復時に再生位置が飛ぶ。
- **好機（既存資産で無欠落化が可能）**: `slice-ingest.ts:70` のリングバッファ push はヒステリシス判定より無条件先行のため、LIVE 輻輳中もサーバーは全フレームを無欠落で保持している。送出ゲートの切り替えだけで無欠落タイムシフト継続が実現できる。

## 2. オーナー裁定（2026-12-06）

| # | 決定点 | 裁定 |
| :-- | :--- | :--- |
| D-1 | 不具合 A の修正方針 | **3-A**: LIVE 総投入深度上限を再アンカー帯域 coverage まで拡大（プロトコル無変更・定常遅延無影響）。3-B（クライアント飽和検知→移行トリガー新設）は却下 |
| D-2 | `CATCHUP_DRAINED` | 意味縮小して存続（`targetBufferMs === 0` 専用）。完全削除は却下 |
| D-3 | LIVE 輻輳→CATCHUP 移行トリガー | 高水位超過（`SOCKET_CONGESTED`）即時移行。新設の滞留継続条件は作らない |
| D-4 | 移行時クライアント挙動 | 同一 epoch `RESET_PLAYBACK_PIPELINE` + サーバー RING 再供給（無欠落・非ジャンプ）。保持温存+供給点オフセットは却下 |
| D-5 | PR 分割 | 先行仕様 PR → 実装 PR |
| D-6 | 保持幅定数 | 本書 §4 の境界値計算＋決定論的シミュレーション（AC-32 RED→GREEN）で暫定値を確定し、仕様 04 §6 に記録 |

**追加要件 3 点（オーナー指示）**:
1. **CONFIG 再送保証**: `START_CATCHUP_PACER` 効果シェルは ① `STREAM_STATE CATCHUP` ブロードキャスト → ② 映像・音声 `CONFIG` 再送（`sendCurrentConfigsToPrimary` 相当）→ ③ `CatchupPacer` 送出開始、の順序を保証する（クライアントは `RESET_PLAYBACK_PIPELINE` でデコーダ未構成になるため、CONFIG なしの再配送はデコード不能）。ブロードキャストは遷移が先行宣言する `BROADCAST_STATE` 効果が実行し、シェルはその後段の CONFIG 再送と送出開始を行う（責務分担は §3.1 / §3.2 正典）。
2. **ヒステリシス残留防止**: 移行時に当該プライマリソケットの `SocketLiveHysteresis`（`droppingGop`）をリセットし、後続 `LIVE` 復帰への古いドロップ状態の残留を防ぐ。
3. **inFlight 上限の明文化**: `limitFrames` を拡大しても `planFeeds()` のスロット満杯抑止（`inFlight + 描画スロット占有率 ≥ renderSlotMaxFrames` で投入停止）により WebCodecs デコーダ同時投入数は従来どおり浅く保たれ、増加するのはデコード前圧縮パケット層のみであることを仕様 04 §2.1・AC-21/AC-32 および本書 §4.3 で担保する。

## 3. 採用設計

### 3.0 単一整合モデル

> `targetBufferMs > 0` のプライマリは、いかなる通信悪化経路においても「クライアント保持 ≤ `targetBufferMs` ＋ サーバーリングバッファ残量」の無欠落タイムシフトとして 1.0x 連続再生を継続する。ライブエッジへの復帰は明示経路（`USER_INTERACTION` / HUD LIVE タップ = `STREAM_RESET` / `BUFFER_HOLD` 生成再開時の世代進行 / 新規セッション参加）のみ。`targetBufferMs === 0`・`INTERACTIVE`・`SECONDARY_STREAMING` は従来どおりの低遅延 GOP スキップを維持する。

### 3.1 shared（単一遷移関数・SSOT）

- `StreamingEvent`: `SOCKET_CONGESTED` にペイロード `targetBufferMs: number` と `resumePtsUs: number | null` を追加（投入側 `IngestRouter` が settings・確認済み PTS を読み、遷移関数は純粋のまま）。
- `StreamingEffect`: `START_CATCHUP_PACER` を新設（サーバー側のみ実行。クライアント側シェルは no-op case 追加で `assertNever` 通過）。
- 遷移表変更点:
  - `LIVE + SOCKET_CONGESTED(targetBufferMs > 0, resumePtsUs ≠ null)` → `CATCHUP { targetBufferMs, resumePtsUs }`、effects `[BROADCAST_STATE, START_CATCHUP_PACER]`（`commitTransition` は先頭から順次実行し、`BROADCAST_STATE` で `STREAM_STATE CATCHUP` を先にブロードキャストしてからシェルが CONFIG 再送と pacer 送出を実行する）。**epoch は進めない**。
  - `LIVE + SOCKET_CONGESTED(targetBufferMs === 0 または resumePtsUs === null)` → 自状態 + `ENTER_LIVE_HYSTERESIS`（従来維持）。
  - `INTERACTIVE + SOCKET_CONGESTED` → 無変更（自己遷移 + `ENTER_LIVE_HYSTERESIS`）。
  - `LIVE + SESSION_ACTIVATED(resumeCatchup)` → `CATCHUP`、effects に `RESET_PLAYBACK_PIPELINE` を追加（`BROADCAST_STATE` は既存の changed 判定維持）。クライアント側は同一 epoch の全層消去で重複配送を遮断する。
  - `CATCHUP + CATCHUP_DRAINED → LIVE + FLUSH_CATCHUP_QUEUE` の行は維持（発火が `targetBufferMs === 0` に限定されるため遷移関数は不変。イベント発火側の縮小は pacer 側で担保）。
- `calculateVideoFeedDepthLimit(targetFps)` を §4 の coverage 式へ改定（`VIDEO_FEED_DEPTH_CONSTANTS` 体系にマージン定数を追加）。

### 3.2 server/streaming

- `CatchupPacer`: 初期バックログ送出完了（キュー空）時の挙動を `targetBufferMs` で分岐。`targetBufferMs > 0` では非武装化せず **armed-idle** へ移行（ポンプタイマーのみ停止、コールバックとフローゲートは維持）。後続 `enqueue()`（CATCHUP 中の新規生成、`slice-ingest.ts:79` の既存経路）でポンプ再開し 1.0x 継続供給。`onDrained` は発火しない。`targetBufferMs === 0` では従来どおり `onDrained` 発火 → `CATCHUP_DRAINED` → `LIVE`。
- `IngestRouter`: `congestionTriggered` 時の commit を `{ type: "SOCKET_CONGESTED", targetBufferMs, resumePtsUs }` へ拡張（`targetBufferMs` は settings、`resumePtsUs` は `session.getPrimaryConfirmedPtsUs(epoch)`）。セカンダリ ループは commit しない既存構造を維持（波及不変条件）。
- `StreamingController.commitTransition`: 移行は effects を `[BROADCAST_STATE, START_CATCHUP_PACER]` の順序で宣言し先頭から順次実行する。責務分担: `BROADCAST_STATE` が先に `STREAM_STATE CATCHUP` のブロードキャストを実行し、`START_CATCHUP_PACER` シェルがその後で追加要件 1・2 を次の順序で実行する:
  1. 当該プライマリへ `sendCurrentConfigsToPrimary` 相当（映像・音声 CONFIG）を再送。
  2. `catchupPacer.start(ringBuffer.sliceFromKeyframe(resumePtsUs, keyframeLookbackMaxMs), targetBufferMs, ...)` で再シーディングし送出開始（join 経路 `startCatchupDrain` と同一処理へ集約）。
  3. `registry` 経由で当該ソケットの `SocketLiveHysteresis.reset()` を実行（`droppingGop` 残留防止）。
- `RESET_PLAYBACK_PIPELINE` はサーバー側シェルで no-op case 追加（クライアント側は既存 shell が実行）。

### 3.3 client/media

- `playback-streaming-shell.ts`: `START_CATCHUP_PACER` の no-op case 追加（`assertNever` 網羅）。`RESET_PLAYBACK_PIPELINE` 効果は既存 shell（`resetPipelinesForEpoch` が liveQueue / catchupQueue / preDecodeQueue / videoDecoder / audioPlayer / syncClock / stats の全層をカバーすることを確認済み）を流用。
- `pre-decode-queue.ts` / `pre-decode-policy.ts`: 変更不要。上限数値は shared 側改定が `getMaxQueueLimit` 経由で自動追従する。`planFeeds` のスロット満杯抑止（16 枚）は不変（追加要件 3）。
- 音声側（`audio-playback-scheduler.ts` 含む）: 変更不要。CATCHUP 持続中は `ACCUMULATE` 方針（剪定なし）が純粋射影で継続する。

### 3.4 旧資産の同時削除

- 仕様 03 §2.4 の旧「`B ≤ targetBufferMs` は即 `CATCHUP_DRAINED` → `LIVE` + スキップ量 ≤ B + 1 GOP」記述（本先行仕様 PR で削除済み）。
- 仕様 03 旧 AC-11（LIVE 輻輳時 CATCHUP 非遷移）は `INTERACTIVE` 軸へ改訂（同 PR で削除済み）。
- Plan 004 §2.2 の `B ≤ targetBufferMs` 行は後続改訂注記で廃止明示（同 PR）。
- docs/domain/client-media.md 裁定 15 は Plan 005 裁定 19 で改訂（同 PR）。
- 実装 PR で削除対象: `CATCHUP_DRAINED` を無条件発火していた pacer の旧分岐、旧不変条件コメント（「LIVE 輻輳で CATCHUP 非遷移」を引用するコードコメント）。既存テストの `CATCHUP_DRAINED` 経路 describe（`client/test/playback-avsync.test.ts` の AC-13 / AC-22 系）は `targetBufferMs === 0` 専用経路の覆盖として維持し、テスト名・fixture を新意味論へ整合させる。

## 4. 境界値計算と暫定定数（D-6）

### 4.1 要求の定式化

- 記号: `R = reAnchorThresholdMs = 1,500 ms`、`slot = renderSlotMaxFrames = 16`、`W = limitFrames + slot`（総保持幅・枚）、フレーム間隔 `= 1000 / fps`。
- 受理ゲート閉鎖（発振の駆動因子）は `backlog + decodeQueueSize ≥ limitFrames` かつ backlog 内完全 GOP 不在の時のみ発生する。バースト深度 `D`（秒）の到着に対し `D × fps ≤ W` なら全フレームを保持でき、ゲートは閉じない。
- したがって保証要件は **`W × (1000 / fps) ≥ D_max × 1000 + マージン`**。`D_max` はサーバー高水位未満でクライアントに到達しうる最大バースト深度。

### 4.2 D_max の算出（サーバー高水位から）

高水位 = `clamp((bps / 8) × 3.0, 512 KiB, 1536 KiB)`（`shared/src/geometry/watermarks.ts:94-109`）。バーストバイト数 = `bps × D / 8` がこの超えない範囲の `D`:

| ビットレート | 高水位 | D_max（高水位未満で LIVE 残留） |
| :--- | :--- | :--- |
| 12 Mbps | 1,536 KiB（クランプ） | 1.05 秒 |
| 8 Mbps | 1,536 KiB（クランプ） | 1.57 秒 |
| 4 Mbps | 1,500 KiB | 3.0 秒 |
| 2 Mbps | 750 KiB | 3.0 秒 |
| 1 Mbps | 512 KiB（フロアクランプ） | 4.19 秒 |

典型視聴ビットレート 1.4〜12 Mbps では `D_max ≤ 3.0 秒`。1.4 Mbps 未満では `D_max` が 4.19 秒（1 Mbps）まで増加するが、その場合の超過分は §4.4 の有界回復経路（WAIT + PLL、超えは `REANCHOR_LIVE`）が処理する。

### 4.3 暫定定数（shared SSOT・仕様 04 §6 に暫定記録）

- `LIVE_RETAIN_COVERAGE_MS = 3,500`（暫定）= `D_max` 典型上限 3,000 ms + ジッタマージン 500 ms。マージンの役割: inFlight 計数のゲート粒度（AC-26 の実測完全性は担保済み）、フィードバック遅延、バーストの GOP 粒度超過入り。
- 式: `calculateVideoFeedDepthLimit(fps) = max(clamp(round(fps / 3), 14, 24), ceil(LIVE_RETAIN_COVERAGE_MS × fps / 1000) − renderSlotMaxFrames)`、整合クランプ `[14, 240]`。
  - 30 fps: `max(14, ceil(105) − 16) = 89` 枚（総保持幅 105 枚 = 3.5 秒）
  - 60 fps: `max(20, ceil(210) − 16) = 194` 枚（総保持幅 210 枚 = 3.5 秒）
- メモリ目安: 1080p 平均 ~17 KB/フレーム換算で 194 枚 ≈ 3.3 MB（圧縮単位のまま。車載で十分）。
- 実装 PR 確定（2026-12-06・裁定 D-6）: 決定論的シミュレーションにより式へ **+2 のグラニュリティ補正**（`ceil(coverage × fps / 1,000) − renderSlotMaxFrames + 2`）を適用して確定した。受理検査深度が `backlog + decodeQueueSize`（inFlight ≥ 1）かつ厳密不等式で判定するため、補正なしでは 3.5 秒境界で coverage が 1〜2 枚不足する。RED→GREEN 実測と境界結果は仕様 04 §6 に記録する。
- **inFlight は shallow のまま（追加要件 3）**: `planFeeds` の `inFlight + renderSlotOccupancy ≥ slot(16)` 抑止は不変のため、WebCodecs デコーダ同時投入数は上限拡大と無関係に < 16 を維持。深くなるのは `PreDecodePacketQueue` の圧縮層のみ。`feedBudgetExhausted`（`inFlight ≥ limitFrames`）は実質非活きのバックストップになる。

### 4.4 保証範囲の帰結（境界の両側）

- `D ≤ 3.5 秒`: 破棄ゼロ・ゲート閉鎖ゼロ・ドリフト非増大（音声と映像が同一深度を 1.0x で並行排出）。AC-32 の保証帯域。
- `3.5 秒 < D` かつドリフトスパイク `≤ R`: 超過分のみ GOP 安全破棄（参照整合維持）→ 単発の WAIT + PLL 大ズレ安全網（±2.0 ms/frame）で収束。消費速率 = 到着速率に戻るため再飽和せず、**発振ループの構成要素（毎 GOP 再飽和）が成立しない**。
- ドリフトスパイク `> R`: 既存 `REANCHOR_LIVE`（音声同時再アンカー付きの設計済み有界回復）。
- 3.5 秒超のバーストは高水位超過と複合するため、実運用では §3.2 の `CATCHUP` 移行（無欠落）へ移行する経路が先行することが多い。

### 4.5 決定論的シミュレーションによる確定手順（T1）

1. 現行定数（14/20 枚）で 30 fps・60 fps の 2〜3 秒バースト注入テストを書き、受理ゲート閉鎖と FPS 発振を RED で実測する。
2. §4.3 の暫定定数を採用し GREEN を確認する。
3. 境界の両側テスト: `D = 3.5 秒`（境界内・ゲート閉鎖ゼロ）と `D = 4.0 秒`（境界超・単発破棄 + 有界収束、周期破棄なし）を同一 describe に保持する（しきい値両側規則）。
4. マージン 500 ms の妥当性を境界扫描（3.0〜4.5 秒）で確認し、暫定値のまま仕様 04 §6 へ記録する。実機テレメトリ（`av_drift` / `video_long_wait` / 受理ゲート閉鎖件数）でのキャリブレーションは別案件とする。

## 5. 却下した案

| 案 | 却下理由 |
| :--- | :--- |
| 3-B: クライアント飽和検知 → CATCHUP 移行トリガー新設 | プロトコル表面（新フィールド・新イベント）とジッタ毎の移行コスト（パイプラインリセット + 音声短窓）が増大する。3-A で同一帯域を保証できる |
| `CATCHUP_DRAINED` 完全削除 | `targetBufferMs === 0` の「追いついたらライブ端へ合流する」低遅延意味論を失う |
| 移行時クライアント保持温存 + サーバー供給開始点オフセット | 重複回避の窓計算が clientBuffered 推定に依存して複雑化し、GOP 整列と A/V 同時追従の保証が弱化する。D-4 の全消去 + RING 再供給が構造的に単純 |
| 輻輳滞留継続条件（N 回 / 一定時間）での移行 | 新設の状態・タイマー増（No Boolean Soup 趣旨）。高水位超過自体が已有の厳密な検知点 |
| Plan 004 却下案⑤の再導入（FLUSH 削除のみ・LIVE 遷移維持） | LIVE 側 14 枚収束の GOP 間引きで欠落増という元の反論が有効なまま。本設計は移行先を CATCHUP（accumulate・破棄窓 target + 4,000 ms）として反論を回避する |

## 6. AC ↔ テスト対応表（実装 PR 本文にも記載する）

| AC | テスト（新規 describe・1 AC = 1 describe） |
| :--- | :--- |
| 仕様 03 AC-23（`B ≤ targetBufferMs` の無欠落継続） | `server/test/integration/session-power-stream.test.ts` 系: バックログ 8 秒で resume catchup → 初期送出完了後も pacer armed-idle で 1.0x 継続供給・`CATCHUP_DRAINED` 不発・head 間引き 0・60 秒維持 + pacer 単体（armed-idle → enqueue 再開） |
| 仕様 03 AC-24（`targetBufferMs === 0` の drained のみ発火） | 同上: `targetBufferMs = 0` で送出完了 → `CATCHUP_DRAINED` → `LIVE` + クライアント live-jump（既存 AC-13/AC-22 describe を target=0 fixture へ整合） |
| 仕様 03 AC-25（LIVE 輻輳タイムシフト移行） | サーバー統合: 高水位超過 → epoch 不変 `CATCHUP` 遷移 → ブロードキャスト → CONFIG 再送 → pacer 再シーディング送出の順序・`droppingGop` リセット・ migration 区間の無欠落再配送。クライアント結線: `STREAM_STATE CATCHUP` 受信 → 同一 epoch `RESET_PLAYBACK_PIPELINE` → アンカーから非ジャンプ連続再生 |
| 仕様 03 AC-26（低遅延 3 保持） | サーバーユニット 3 ケース（describe 分割）: `INTERACTIVE` / `SECONDARY_STREAMING` / `targetBufferMs === 0` で高水位超過仍々ヒステリシス GOP スキップ維持 |
| 仕様 03 AC-11 改訂（`INTERACTIVE` 軸） | 遷移表テスト（`shared/test/streaming-fsm.test.ts` expectedMatrix 更新）+ 上記 AC-26 の `INTERACTIVE` ケース |
| 仕様 04 AC-32（ジッタ発振抑止・30/60 fps） | `client/test/playback-avsync.test.ts` 系: §4.5 の手順（RED 実測 → 暫定定数 GREEN → 境界両側・境界扫描） |
| 仕様 04 AC-21 改訂（coverage 上限式・inFlight shallow） | `shared/test/geometry.test.ts`: 新式の境界（fps 境界・クランプ・coverage 不変条件）。`client/test/pre-decode-policy.test.ts` / `pre-decode-queue.test.ts`: 新上限での受理ゲート挙動・`inFlight < 16` 維持 |
| 遷移表 5×N 全 entry・guardrails | `shared/test/streaming-fsm.test.ts`（fixture・expectedMatrix 4 箇所同期）、`test/guardrails/invariants.test.ts` 無変更 PASS |
| 既存回帰 | 仕様 03 AC-17〜AC-22・仕様 04 AC-04/AC-13/AC-14/AC-20/AC-22/AC-23/AC-26〜AC-31 は無変更で全 PASS 必須 |

## 7. 実装スコープ（実装 PR・本先行仕様 PR のマージ後）

| ファイル | 変更 | 削除 |
| :--- | :--- | :--- |
| `shared/src/state/streaming-fsm-types.ts` / `streaming-fsm-transition.ts` | `SOCKET_CONGESTED` ペイロード・`START_CATCHUP_PACER` 効果・LIVE 分岐遷移・`RESET_PLAYBACK_PIPELINE` 効果追加 | 旧「LIVE 輻輳で CATCHUP 非遷移」コメント |
| `shared/src/geometry/watermarks.ts` | `calculateVideoFeedDepthLimit` coverage 式・マージン定数 | 旧 `[14, 24]` クランプの直書き参照コメント |
| `shared/test/streaming-fsm.test.ts` | fixture・expectedMatrix 同期（4 箇所ルール） | — |
| `server/src/domains/streaming/catchup-pacer.ts` | armed-idle 分岐・`onDrained` 発火条件縮小 | 旧無条件 `finishDrain` 分岐 |
| `server/src/domains/streaming/slice-ingest.ts` | commit ペイロード拡張 | — |
| `server/src/domains/streaming/streaming-controller.ts` | `START_CATCHUP_PACER` シェル（順序保証・CONFIG 再送・hysteresis reset・join シーディング共有化）・`RESET_PLAYBACK_PIPELINE` no-op | — |
| `client/src/media/playback-streaming-shell.ts` | `START_CATCHUP_PACER` no-op case | — |
| `docs/specs/04-client-playback-avsync.md` §6 | 暫定値の確定記録（シミュレーション結果） | — |

## 8. 実機再検証（実装 PR マージ後・TrueNAS 検証機）

1. 2〜3 秒バースト注入（回線エミュレーション）× 30 fps / 60 fps: 映像 FPS が 4 秒以内に `targetFps` へ回復、`pre_decode` 破棄 0、音声剪定・ジャンプなし。
2. 10 秒通信断 → 再接続（`B ≤ targetBufferMs`）: `CATCHUP` 維持・HUD `BUF` 表示・live-jump 不在・連続再生。
3. 10 秒輻輳（WS 未切断）: 高水位超過で `CATCHUP` 移行（`streaming_transition` ログ）、epoch 不変、移行区間無欠落、再生位置ジャンプなし。
4. `targetBufferMs = 0` / `INTERACTIVE` 操作中: 従来どおりヒステリシス GOP スキップ（低遅延維持）。
5. HUD LIVE タップ復帰が A/V 同時（既存経路の回帰確認）。
合格条件は `/api/metrics/history` と `streaming_transition` 構造化ログで機械検証する。

## 9. ロールバック

先行仕様 PR はコード無影響（ revert 不要）。実装 PR はトピックブランチ + 既存スナップショットイメージへのタグ戻し（`midclt call app.stop/start tesroid`）で復旧可能（Plan 004 §7 と同運用）。