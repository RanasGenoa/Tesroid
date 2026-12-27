# Plan 009: 高度なセキュリティ強化・端末承認・永続構造化ログ（WebRTC 非依存・本流完結型）

> 作成日: 2026-12-27 JST
> トラック: フル DDD（`AGENTS.md` §6.1。`shared`・`server/auth`・`server/session`・`server/infra`・`client/ui` を跨ぎ、認証状態・セッション契約・永続ストアを拡張するため、先行仕様 PR → 段階的実装 PR で進行する）
> ベースブランチ: `release/v2.3.0`（`v2.2.2` / `d5ab4a0` 起点）
> 先行仕様: 本 PR（Plan 009・`docs/domain/auth-settings.md`・仕様書 01 / 02 / 07 / 08 / 09・`docs/architecture.md`）。後続の実装 PR 本文には先行仕様 PR 番号（`Refs #<本 PR 番号>`）を明記する。

---

## 1. 目的とスコープ

インターネットへ公開した Tesroid に対する現実的な脅威（Certificate Transparency 公開ログ経由の URL 発見、未承認端末による 10 回誤入力ロックアウト DoS、コンテナ再作成時のログ消失、車内での毎回の PIN 入力負荷と点検預け時の安全バランス）を、**既存の Fastify + 単一多重化 WebSocket・単一コンテナ構成のまま** 解決する。

**明確なスコープ外（本計画で導入しないもの）**:
- WebRTC DataChannel 輸送層（`node-datachannel` 等のネイティブ C++ 依存）
- Cloudflare Workers シグナリング基盤および外部クラウド依存ツールチェーン
- 公開済み GHCR イメージのビルド不要モデル・Windows / NAS Docker GUI 対応・マルチディスプレイ（前席 `PRIMARY` + 後席 `SECONDARY`）を損なう変更

---

## 2. オーナー裁定（2026-12-27）

| # | 決定点 | 裁定 |
| :--- | :--- | :--- |
| D-1 | 統合先ブランチ | `release/v2.3.0` を作成し、仕様 PR および Phase 1〜4 の実装 PR を段階的に `release/v2.3.0` へ集約する |
| D-2 | 端末承認ゲートと QR 招待の既定値 | **既定 OFF（`enabled: false`）** のオプトイン方式。管理用スマホ招待 QR も既定では生成・表示せず、設定画面での明示操作時のみ 1 回限り・10 分 TTL でオンデマンド生成する（管理スマホ 1 台以上登録されるまでゲート有効化不可） |
| D-3 | `TRUST_PROXY` 既定値 | **既定 `false`（安全側）**。Caddy / Nginx / VPS 中継配下では `loopback` または `true` を明示設定する（メトリクス・テレメトリのループバック免除は転送ヘッダー検出時に免除しない既存ルールを維持） |
| D-4 | `TESROID_LOG_DIR` 既定値 | **既定空文字（OFF＝ディスク I/O ゼロ）**。設定時のみ `<TESROID_LOG_DIR>/tesroid-YYYY-MM-DD.jsonl`（UTC 日付・14 日保持・書込失敗時 fail-open）へ追記する |
| D-5 | クライアント診断イベントの経路 | 別経路の新設はせず、既存のオプトイン詳細テレメトリ（仕様 08 §2.2・WS `0x15`）へ `network/page_load` と `pacer/playback_stall` を統合する |

---

## 3. 段階的 PR 構成（すべて `--base release/v2.3.0`）

| PR | ブランチ | 内容 | 対象 AC / 完了条件 |
| :--- | :--- | :--- | :--- |
| **PR 1（本 PR）** | `docs/plan-009-security-logging-specs` | 先行仕様 PR: 本計画書、`docs/domain/auth-settings.md`、仕様 01 / 02 / 07 / 08 / 09、`docs/architecture.md` | `npm run check` / `npm test` / `npm run build` PASS、オーナー合意 |
| **PR 2（Phase 1）** | `feat/structured-file-log-and-rate-limit` | `FileTeeStructuredLogger`（`TESROID_LOG_DIR`）、`AuthRateLimiter`、`TRUST_PROXY` 厳密パース、HTTP/WS 認証レート制限、`docs/NETWORK.md` プロキシ設定案内 | 仕様 01 AC-21、仕様 08 AC-11 / AC-12（`auth_rate_limited`）、仕様 09 AC-07 |
| **PR 3（Phase 2）** | `feat/device-approval-gate` | Stub-First `shared/src/auth/pairing-fsm.ts`、`DeviceAuthStore`（`/data/device-auth.json`）、`/pair/`・`/pair/admin/`、設定モーダルのセキュリティ項目（既定 OFF・オンデマンド QR 招待）、WS `deviceId` 紐づけと対象限定切断（`4401`）、`FACTORY_RESET_DATA_ENTRIES` 追加、`docs/DEPLOYMENT.md` 緊急復旧手順 | 仕様 01 AC-22〜25、仕様 02 AC-15、仕様 07 AC-24 / AC-25（`/pair/`・`/pair/admin/`）、仕様 08 AC-12（`device_pairing_lifecycle`） |
| **PR 4（Phase 3）** | `feat/pinless-remembered-device` | 2 鍵 `HttpOnly` Cookie（`tesroid_device` + `tesroid_trust`）、記憶トークン SHA-256 永続化、WS `DEVICE` 認証フレーム、PIN 変更時全失効、`#paused=1` 自動ログイン抑止、PIN 画面「PIN なしで接続」ボタン | 仕様 01 AC-26 / AC-27、仕様 07 AC-25（PIN 省略ボタン）、仕様 08 AC-12（`device_trust_lifecycle`） |
| **PR 5（Phase 4）** | `feat/client-stall-page-load-telemetry` | 既存テレメトリ（WS `0x15`）への `network/page_load` および `pacer/playback_stall`（2 秒以上）追加 | 仕様 08 AC-13 |

---

## 4. 主要アーキテクチャ契約・不変条件

1. **既存アーキテクチャ境界と責務上限の維持**:
   - すべての新規・編集ソースファイルは 500 行上限（`AGENTS.md` §3.1）を遵守し、責務単位（例: `rate-limiter.ts`, `device-auth-store.ts`, `device-cookie.ts`, `routes-pairing.ts`）に分割する。
   - `shared/src/auth/pairing-fsm.ts` はランタイム依存ゼロで定義し、ペアリング申請状態遷移を `assertNever` 付き単一純粋遷移関数 `transitionPairingState` に集約する（Phase 2 で Stub-First 実装）。
   - ドメイン間連携は `app/` で配線された狭い Port 契約経由のみとする。
2. **ロックアウト DoS 遮断の順序不変条件**:
   - 端末承認ゲート有効（`enabled: true`）時、未承認リクエストは `POST /api/auth/verify` および `/ws` で **PIN 照合・`lockout.json` 更新の前に即 HTTP `401` 拒否** する。
   - IP レート制限超過（HTTP `429` + `Retry-After`）も同様に `lockout.json` の連続失敗回数を消費しない。
3. **ステートレス車載ブラウザ・タッチ専用・秘密非露出**:
   - ブラウザ `localStorage` は一切使用しない。端末承認および PIN 省略の鍵は `HttpOnly; Secure; SameSite=Strict` Cookie のみに保持し、JavaScript から秘密値を読ませない。
   - `/pair/` および `/pair/admin/` も完全タッチオンリー制約（`window.prompt` / `window.confirm` / キーボード前提操作なし・`<video>` なし）に従う。
   - 構造化ログ（stdout および日次ファイル）には生 PIN・トークン・Cookie 値・セッション ID・IP アドレスを一切出力しない。
4. **マルチディスプレイ互換（仕様 02）**:
   - 前席（`PRIMARY`）および後席（`SECONDARY_STREAMING` / `SECONDARY_STANDBY`）は各自の承認済み `deviceId` で同時接続できる。
   - 遠隔解除（`revoke`）時は対象 `deviceId` に紐づく WS 接続のみコード `4401` で切断し、他の承認済みディスプレイの視聴を継続させる。
5. **永続データ管理と緊急復旧**:
   - `/data/device-auth.json` を `FACTORY_RESET_DATA_ENTRIES` に含め、完全リセット時に古い承認端末を残さない。
   - 管理用スマホ紛失時の緊急復旧として、`/data/device-auth.json` の削除とコンテナ再起動により承認ゲートを安全に解除（`settings.json`・Chrome プロファイルは保持）できる。

---

## 5. テスト戦略・品質ゲート

- テストは `vi.mock` による内部実装モックを禁止し、外部 I/O Port Fake（`AtomicJsonStore` 等）と `Clock` 注入のみで AC 1:1（`1 AC = 1 describe`）を検証する。
- 各 PR 作成前に `npm run check`（Biome + `tsc --noEmit`）、`npm test`（`test/guardrails/invariants.test.ts` 含む）、`npm run build` の全 PASS を必須とする。
