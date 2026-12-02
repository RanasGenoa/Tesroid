# Plan 003: クライアント・デコード前圧縮パケットキュー（P0-4）

> トラック: フル DDD（AGENTS.md §6.1。既存集約＝CATCHUP 蓄積・再生パイプラインの再設計に該当）。
> 設計合意: `docs/domain/client-media.md` §7 裁定 9〜13（オーナー合意 2026-12-03、D1〜D5）。
> 先行仕様: 本 PR 内の仕様 04 §2.1 改定 + AC-13 改定 + AC-20/AC-21 新設。実装 PR は本仕様 PR を `Refs #` で参照する。

---

## 1. 目的と根本原因

CATCHUP のバッファ蓄積が復号済み raw フレーム（1080p で約 3.1 MB/枚）で保持されているため、`ringBufferMaxBytes = 48 MiB` 予算では約 16 枚 ≈ 0.54 秒@30fps しか蓄積できず、仕様 04 §2.1 の目標先行深度 `0〜30 秒`（`targetBufferMs.max = 30_000`）が原理的に到達不能である。症状パッチ（上限引き上げ・解像度別特例）ではなく、**圧縮パケットのデコード前保持層**を新設して根本解決する。

現状の実測根拠（`restart/v2` 断面 5c81c00）:

- 映像パケットは視聴状態に依らず即 `decode()` 投入（`client/src/media/playback-frame-intake.ts:44`）。
- LIVE/CATCHUP 分離は復号後キュー選択のみ（`playback-frame-intake.ts:79,85`、`shared/src/state/streaming-fsm-selectors.ts` の `selectQueueKind`）。
- `CatchupVideoQueue` は raw フレーム byte/depth 上限で超過破棄（`client/src/media/frame-queues.ts:163-212`）。
- intake 側に「delta かつ `decodeQueueSize` ≥ max で即破棄」の特別ゲート（`playback-frame-intake.ts:38-42`）。
-投入上限定数 `VIDEO_DECODER_CONSTANTS`（14/24/fps÷3）が client 側 `avcc-parse.ts:3-8` に置かれ shared の単一正典にない。

## 2. 確定済み設計裁定（D1〜D5、オーナー合意 2026-12-03）

| # | 論点 | 裁定 |
| :-- | :-- | :-- |
| D1 | スコープ | 映像のみ。音声は仕様 04 §2.2 のジッタバッファが圧縮 Opus のデコード前保持を既に担っており、対称実装は SSOT 違反 |
| D2 | LIVE 上限 | pre-decode 滞留 + `decodeQueueSize` の**総投入深度**で一律上限。既存 maxQueueLimit 予算（30fps=14、60fps は `round(fps/3)` を `[14,24]` へクランプ）を移管・統合し `shared/src/geometry/watermarks.ts` の単一正典へ |
| D3 | 飽和ドロップ | intake 側特別ゲートは削除し、圧縮層の GOP 安全バックプレッシャへ統合 |
| D4 | 復号後 CATCHUP キュー | 構造は残し浅い描画スロットへ縮小。byte/duration 上限は pre-decode 層へ移管し二重管理を撤去 |
| D5 | epoch/CONFIG 配置 | pre-decode 入口で epoch ゲート → CONFIG 即時適用 → キーフレームゲートへ一元化 |

## 3. フェーズ分割（Stub-First 順序、AGENTS.md §3.1）

### P0: ベースライン実測（実装前・閾値は推測で置かない）

TrueNAS 基準機（`midclt` 運用）で現行断面の CATCHUP 挙動を `/api/metrics/history` から採取: `videoBufferedMs` 分布、到達深度、`droppedFrames`、A/V drift。合格閾値はこの実測値に対して決める。

### P1: shared 単一正典 + 純粋関数スタブ（決定論的単体テスト先行）

- `shared/src/geometry/watermarks.ts` へ `VIDEO_FEED_DEPTH_CONSTANTS`（min 14 / max 24 / fpsDivisor 3 / errorRecoveryDelayMs 150）と純関数 `calculateVideoFeedDepthLimit(targetFps)` を追加。
- 圧縮層の GOP 単位破棄・live-jump・蓄積深度計算を純粋関数としてスタブ（`planPreDecodeFeeds` / `discardOldestGops` / `latestKeyframeJumpTarget`）。LIVE 飽和政策（未投入完全 GOP の優先破棄、なければ次キーフレームまで受理停止）も同一の純粋関数で表現し、GOP 長 > 上限（30fps=14）のケースで AC-21 と GOP 安全不変条件が同時成立する境界値テストを含む。`Clock` 以外の fake 不使用、内部モック禁止。
- client 側 `VIDEO_DECODER_CONSTANTS`（`avcc-parse.ts:3-8`）と `getMaxQueueLimit` 内の重複計算は同時削除（旧資産同時削除）。

### P2: PreDecodePacketQueue 集約 + intake 配線変更

- `client/src/media/pre-decode-queue.ts` に集約ルート実装。保持は `EncodedVideoPacket { streamEpoch, ptsUs, isKeyframe, payload(AVCC), byteLength }` のみ。
- `routeMediaFrame` は入口ゲート（epoch → CONFIG 即時 `configure` → キーフレームゲート）のみ担当し、受理パケットは queue へ投入する。intake 側飽和ドロップ特別ゲート削除（D3）。
- 復号出力の行き先（`handleDecodedVideoFrame`）と同期ステップ・PLL・strict 1x は変更しない。

### P3: 投入計画 + 描画スロット縮小 + フィードバック深度

- 視聴状態セレクタ駆動の投入計画（LIVE/INTERACTIVE: 総投入深度上限内、CATCHUP/BUFFER_HOLD: 描画スロット空き時のみ GOP 境界から順次）。
- `CatchupVideoQueue` の byte/duration 上限を削除しフレーム数上限のみの浅いスロットへ（D4）。`FLUSH_CATCHUP_QUEUE` 効果実行シェルは圧縮層 live-jump + スロット `dropOlderThan` の両層へ。
- `PLAYBACK_FEEDBACK.videoBufferedMs` = pre-decode PTS 深度 + 復号後キュー PTS 深度（サーバー側 §2.6 計算式は無変更）。

### P4: 実機 A/B 検証（TrueNAS 基準機）

- P0 ベースラインと同条件で比較。合否: `videoBufferedMs` が CATCHUP で `targetBufferMs` に到達、`droppedFrames`・drift 分布が悪化しない、復号フレーム数（=メモリ）が増加しない。

## 4. AC ↔ テスト対応表（AGENTS.md §3.3）

| AC | 検証内容 | テスト |
| :-- | :-- | :-- |
| AC-13（改定） | 圧縮層 GOP 単位破棄・キーフレーム未着待機・live-jump | `client/test/playback-avsync.test.ts` 現行 AC-13 describe を圧縮層観測へ改定 |
| AC-20（新） | CATCHUP 実効蓄積深度（`targetBufferMs` 到達・48 MiB 以内・復号フレームは浅いまま） | 新 describe「仕様 04 AC-20 …」+ shared 純粋関数の境界値単体 |
| AC-21（新） | LIVE 総投入深度上限（pre-decode 滞留 + `decodeQueueSize` ≤ 上限） | 新 describe「仕様 04 AC-21 …」 |
| AC-03/AC-02/AC-04/AC-06/AC-10/AC-18（既存） | 振る舞い不変の回帰（キュー分離骨格・epoch 境界・同期収束・strict 1x・再接続再初期化） | 既存 describe 無変更で PASS |

## 5. リスクと対策

- LIVE 応答性: 総投入深度上限（D2）が LIVE 遅延を現状と同等に保つ担保。P4 で drift・FPS を実測比較する。
- メモリ総量: 圧縮層は実バイト計上で精度改善。ただし pre-decode + decoder + 描画スロットの総和で車載上限を守る（AC-20/AC-21 が両端を閉じる）。
- デコーダエラー回復（150 ms 再生成・SPS/PPS 再構成）: 圧縮蓄積は保持し最終キーフレーム境界から再投入。epoch 変更時は `resetForNewEpoch` で全層を閉じる（AC-02 回帰で担保）。
- セカンダリ: pre-decode はプライマリ配信権威前提。セカンダリは feedback 送出なし（AC-11 不変）、音声パケット不受信のまま。

## 6. 完了条件（DoD）

1. `npm run check` / `npm test` / `npm run build` 全 PASS、guardrails 不変条件テスト PASS。
2. AC ↔ テスト対応表の全行に対応テストが存在し、旧飽和ドロップゲート依存テストは削除または改定済み。
3. P0/P4 のベースライン・A/B 実測値を PR 本文に記載（JST、`<SERVER_IP>` プレースホルダー）。
4. 仕様 04 §2.1 / AC-13 / AC-20 / AC-21 と `docs/domain/client-media.md` §7 裁定が実装と一致。
