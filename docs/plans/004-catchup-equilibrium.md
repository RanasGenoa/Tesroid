# Plan 004: CATCHUP 供給・需要平衡の是正（P5 欠陥 D1）

> トラック: フル DDD（AGENTS.md §6.1。`shared`・`server/streaming`・`client/media` の 3 コンテキスト跨ぎ不変条件変更のため `docs/domain/` + 本書 + 先行仕様 PR が必須）。
> 設計相談: agy-advisor plan（2026-12-03）。案 (a-1) 採択・候補 b/c 却下。オーナー合意は本先行仕様 PR（#187）で取得する（§3 決定点）。
> 先行仕様: 本 PR 内の仕様 03 §2.4 改定 + AC-22 新設、仕様 04 §2.1 改定 + AC-23 新設。実装 PR #188 は本文に `Refs #187` を記載する。
>
> 後続改訂（2026-12-06）: §2.2 の `B ≤ targetBufferMs` 行（即 `CATCHUP_DRAINED` → `LIVE` + live-jump flush）は Plan 005 / 仕様 03 AC-23 により廃止された。`targetBufferMs > 0` では `CATCHUP` 維持・非破棄・連続再生が正典（`CATCHUP_DRAINED` は `targetBufferMs === 0` 専用）。本書は当時の裁定の歴史的位置づけでそのまま残す。

---

## 1. 目的と根本原因（実測根拠）

P5-A ラン実測（TrueNAS 基準機 `snapshot-02c3da1`、2026-12-03、`/api/metrics/history` + クライアント統計）:

- AC-19 再開パス（同一 `streamEpoch` で resume catchup）到達後、**映像 fps 中央値 6.0・GOP 間引き 24 枚/秒が 6 分以上継続**する平衡状態にはまった。`videoBufferedMs` は 8.7〜9.6 s（`targetBufferMs = 10,000 ms` の 87〜96%）で GOP ノコギリ状に発振。音声は完全（drift ±50 ms）。自己復帰経路なし。脱出は電源 FSM 排水リセットまたは HUD LIVE タップのみ。

原因分類: **仕様漏れ（2 層複合）**。

- **D1-2（発振）— 供給窓と破棄窓の 0ms 衝突**: クライアント圧縮蓄積の上限が `client/src/media/pre-decode-queue.ts:35` の `maxDepthMs = targetBufferMs`、サーバー送出ゲート窓が `shared/src/geometry/watermarks.ts` `calculateCatchupFlowProfile` の `effectiveWindowMs ≤ targetBufferMs`。両者が同一境界を共有し余裕 0 ms のため、GOP 粒度（既定 2 s）の供給制御とフィードバック遅延で蓄積深度が常に上限を跨ぎ、超過のたびに最古 GOP を破棄 → 60 フレーム / 2.5 s 周期 = **24 drop/s・6.0 fps** の定常発振。
- **D1-1（完了意味論の欠落）— 1.0x 時間保存則**: 生成 1.0x × 再生 1.0x ではリングバックログ `B` が自然に減少せず、`B > targetBufferMs` の平衡で `CatchupPacer` キュー残量は不変となり `CATCHUP_DRAINED` は数学的に永久不発。現行仕様 03 §2.4「キュー排水完了で即 LIVE 遷移」は「排水が進行する」前提の記述のみで、この平衡の扱いが未定義だった。

## 2. 採用設計（案 a-1）

### 2.1 供給窓と破棄窓の厳密分離（shared SSOT）

- `shared/src/geometry/watermarks.ts` へ追加:
  - 定数 `clientAccumulateHeadroomMs = 4_000`（サポート対象 FPS の GOP 2 本分以上。既定 30fps・`GOP_FRAMES=60` で 2 s/GOP × 2、60fps では 1 s/GOP × 2 ≤ 4 s）。
  - 純関数 `calculateClientAccumulateMaxDepthMs(targetBufferMs) = targetBufferMs + clientAccumulateHeadroomMs`。
- `client/src/media/pre-decode-queue.ts` の accumulate 方針は上記関数を参照（`maxDepthMs = targetBufferMs` 直書きは同時削除）。バイト予算 `ringBufferMaxBytes` と LIVE 側総投入深度上限は不変。
- 新規不変条件: **破棄窓 > 供給窓 ≥ 2 GOP**。ヘッドルームはゲート開閉の GOP 粒度・バースト（16 枚/tick）とフィードバック遅延（サンプル窓 ≤ 5 s）による超過入りの吸収のみを担い、目標深度そのものは不変（実効ウィンドウ直下で収束）。

### 2.2 CATCHUP 完了意味論（保存則の明文化）

| バックログ | 挙動 | 復帰経路 |
| :--- | :--- | :--- |
| `B > targetBufferMs` | 無欠落タイムシフト再生として CATCHUP 継続。GOP 破棄 0・実効 FPS = targetFps・深度は実効ウィンドウ直下で収束 | 明示操作のみ（ユーザー操作、配信リセット要求、`BUFFER_HOLD` 生成再開時の世代進行） |
| `B ≤ targetBufferMs` | キュー即空 → `CATCHUP_DRAINED` → `LIVE`。クライアントは保持最新キーフレームへの live-jump flush（音声同時追従は仕様 04 AC-22、evictedCount 非計上）で合流。スキップ量 ≤ `B + 1 GOP` | 自動 |

サーバー head 間引き（`max(2 × 目標バッファ, 30 秒)` 超過）はバックログ成長時のみに発火し、平衡下では不発（AC-17/AC-19 の無欠落保護と両立）。

### 2.3 却下した案（AGY 裁定 + メインエージェント評価）

- **案 (a-2) 無操作での強制 LIVE 復帰**: `B − targetBufferMs` 分の強制スキップを伴い、AC-03 / AC-17 の 25〜30 秒トンネル無欠落保護と正面衝突。既定は却下（オーナーが §3 で差し替え可）。
- **案 b（クライアント自己復帰: サーバー realtime レート切替の検出で CATCHUP 完了）**: 保存則により `B > target` の平衡ではサーバー供給は常に 1.0x で「realtime へ切替わった」信号が存在しない。検出不能な完了条件をクライアント状態機械に追加するのは単一遷移関数契約（AGENTS.md §3.1）にも反する。
- **案 c（平衡を許容し `targetBufferMs` を下げる・帯域適応化する）**: 0ms 衝突と保存則はそのまま、発振振幅が縮むだけ。目標深度を下げると AC-17 の 25〜30 秒無欠落保証が壊れる。
- **AGY 追加提案⑤（同一 epoch `LIVE` 通知の `CATCHUP_DRAINED` マッピングへの変更、FLUSH 削除）**: 不採用。サーバー側 `CATCHUP_DRAINED` 遷移で宣言される副作用が空であるのは正しい（サーバーはクライアントキューを持たない）。クライアント側の live-jump flush は `B ≤ target` 合流の正しい手段（GOP 整列・A/V 同時・非計上）であり、効果なしのマッピングへ変更すると backlog が LIVE 側総投入深度上限（14 枚）収束のための GOP 間引き（ドロップ計上）で消化され、かえって欠落が増える。現行の `SESSION_ACTIVATED` マッピング（#186 で音声同時追従済み）を維持し、§2.2 の意味論を仕様へ明文化する。

## 3. オーナー決定点（本仕様 PR の合意事項）

| # | 決定点 | 既定（本 PR の起案内容） |
| :-- | :--- | :--- |
| D-1 | 完了意味論を案 (a-1)（長断時はタイムシフト継続、復帰は明示操作）と案 (a-2)（無操作強制復帰）のどちらとするか | 案 (a-1)。差し替えの場合は仕様 03 §2.4・AC-22 を改訂 |
| D-2 | `clientAccumulateHeadroomMs` の値 | 固定 `4,000 ms`（サポート FPS すべてで GOP 2 本分以上を担保）。FPS 導出値にしない（エンコーダ GOP 設定とクライアント蓄積の結合を避ける） |

## 4. 実装スコープ（PR #188 `fix/catchup-headroom-and-drain`、Refs #187）

| ファイル | 変更 | 削除 |
| :--- | :--- | :--- |
| `shared/src/geometry/watermarks.ts` | `clientAccumulateHeadroomMs` + 純関数 `calculateClientAccumulateMaxDepthMs` を `CATCHUP_FLOW_CONSTANTS` 体系へ追加（SSOT） | — |
| `client/src/media/pre-decode-queue.ts` | accumulate 方針の `maxDepthMs` を共有関数参照へ | `k.targetBufferMs()` 直書き |
| サーバー供給側（`catchup-pacer.ts` / `slice-join-catchup.ts`） | **変更なし**（送出は既に `evaluateCatchupFlowGate` で実効ウィンドウ化済み。平衡下で head 間引きが不発であることは既存 `calculateCatchupBacklogTrimCount` の境界で担保） | — |
| `client/src/state/slice-ws-frames.ts` | **変更なし**（§2.3 ⑤ 不採用による） | — |

## 5. AC ↔ テスト対応表（AGENTS.md §3.3）

| AC | テスト（新規 describe） |
| :--- | :--- |
| 仕様 03 AC-22（平衡下のタイムシフト継続・無欠落供給） | `server/test/integration/session-power-stream.test.ts`（25 s バックログで resume catchup → 1.0x 進捗フィードバック 60 s 継続：CATCHUP 維持・自発 LIVE 遷移なし・head 間引き 0・送出 FPS = targetFps）+ `server/test/unit/streaming-engine.test.ts`（pacer 残量不変の保存則ユニット） |
| 仕様 04 AC-23（窓分離による平衡状態の無欠落維持） | `client/test/playback-avsync.test.ts`（実効ウィンドウ ≤ target の供給ゲート模倣で 25 s バックログ供給、1.0x 再生 60 s：深度 `[85%, 100%]` 収束維持・予算超過 GOP 破棄 0） |
| 純関数境界（AC-23 随伴） | `shared/test/geometry.test.ts`（`calculateClientAccumulateMaxDepthMs` の target=0 / 30,000 上限設定時の境界、供給窓 < 破棄窓の不変条件テスト） |
| 既存回帰 | AC-17/AC-18/AC-19/AC-20・遷移表 5×11・guardrails は無変更で全 PASS 必須 |

## 6. 実機再検証（TrueNAS P5-D、PR #185〜#188 統合イメージ）

P5-A と同一手順（25 s 断 ×3 + PIN 再認証）。合格条件（#185 の `GET /api/health` streaming ブロックと構造化遷移ログで機械検証）:

- 平衡中の映像 fps 中央値 = targetFps、GOP 間引き ≈ 0 件/s、`videoBufferedMs` ∈ `[8.5 s, 10.5 s]` 連続維持。
- `CATCHUP` 維持の確認（`streaming_transition` ログに自発 `LIVE` 遷移なし）。
- HUD LIVE タップでの復帰が A/V 同時（D2 是正 #186 の実機確認を兼務）。

## 7. ロールバック

イメージ再タグ + `midclt call app.stop/start tesroid`（保持済 `snapshot-02c3da1` / `snapshot-d8f0f3c` へ切戻し可）。
