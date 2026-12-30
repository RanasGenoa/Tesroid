# Plan 011: オプトイン匿名テレメトリ・エラーサマリー自動送信基盤（Tesroid 本体側）

> 関連: [docs/specs/08-observability.md](../specs/08-observability.md), [docs/specs/07-ui-hud-settings.md](../specs/07-ui-hud-settings.md), [docs/specs/09-deploy-infra.md](../specs/09-deploy-infra.md), [docs/architecture.md](../architecture.md)
> 対向リポジトリ（プライベート運用）: `TesroidTelemetryCollector`（`docs/PLAN.md` とワイヤプロトコル v1 で契約共有）

---

## 1. 目的と背景

Tesroid の実環境での安定性・互換性（OS / GPU エンコーダ分布、WebSocket vs WebRTC P2P / TURN 成功率、A/V ドリフト傾向、未捕捉エラー発生率）を継続的に把握し、開発・品質改善に活かすため、**利用者が一度許可するだけで手間なく自動送信できるオプトイン匿名テレメトリ機能**を Tesroid 本体に追加する。

既存の Tesroid v2 は `observability` ドメイン（`MetricsBuffer`・`StructuredLogger`）および `settings` ドメインがすでに分離されているため、配信コア（エンコーダ・バッファリング・A/V 同期・入力制御）に一切手を加えず、独立した Port / Adapter 経由で読み取り専用のスナップショットを安全に送信する。

---

## 2. 守るべき不変条件（Non-Negotiables）

1. **既定完全 OFF（Opt-in）& `DO_NOT_TRACK` 優先**:
   - 初期状態は必ず無効（`enabled: false`）。ユーザーが明示的に有効化するまで鍵生成・登録・外部 HTTP 通信を一切行わない。
   - 環境変数 `DO_NOT_TRACK=1` または `TELEMETRY_REPORTING_ENABLED=false` が指定されている場合は、UI 設定より優先して無条件で無効化する（外部通信ゼロ）。
2. **ホワイトリスト固定スキーマ（ブラックリスト削除禁止）**:
   - 生ログや `.env` を正規表現マスクして送るのではなく、**許可された列挙子・数値・正規化済みコードのみ**で構成した固定 JSON スキーマだけを送信する。
   - IP アドレス、公開ドメイン（`PUBLIC_ORIGIN`）、認証 PIN・トークン・Cookie、TURN 資格情報、Chrome 内の閲覧 URL・ページタイトル・画面データは**型レベルで含めない**。
3. **透明性（ドライラン / プレビュー）**:
   - 送信予定の JSON ペイロードをユーザーがいつでも設定画面・API からそのまま確認でき、送信せずにローカル確認だけできる仕組みを提供する。
4. **完全非同期・fail-open・ゼロ影響**:
   - 送信タイムアウトは短く（3 秒）、失敗時はリトライでキューを溜め込まず破棄する。閉域網・ファイアウォール環境や収集側停止時でも Tesroid 本体の配信・UI・起動に一切影響させない。
5. **ローカルでの重複排除・レート制限**:
   - バグによる送信ループを防ぐため、アプリ側で送信上限（**1 日最大 400 件**・同一エラー指紋は 10 分に 1 回まで・1 バッチ最大 60 サンプル・**ペイロード上限 32 KiB**）を強制する。
6. **外部依存ゼロ・ファイルサイズ上限厳守**:
   - 暗号処理（Ed25519 鍵生成・署名、SHA-256 PoW）および HTTP 送信は Node.js 22 LTS 標準の `node:crypto` とグローバル `fetch` のみを使用し、外部 npm パッケージを増やさない。全ファイル 500 行上限を遵守する。
7. **コア非汚染**:
   - `server/src/domains/streaming`・`encoder`・`browser`・`client/src/media` にテレメトリ送信ロジックを持ち込まない。既存の観測データ（`MetricsBuffer`・`EncoderState`・`StructuredLogger` 集計カウンタ）を購読またはスナップショット参照する。

---

## 3. 非ゴール（本計画に含めないもの）

- Cloudflare Worker / D1 / 自宅収集 Docker の実装（プライベートリポジトリ `TesroidTelemetryCollector` 側で管理）
- ユーザーのブラウザ内操作履歴・閲覧ページ・スクリーンショットの収集
- 既定 ON（Opt-out）でのテレメトリ送信
- 車載ブラウザから収集サーバーへの直接 POST（送信は常に Tesroid Node.js サーバー側で集約して行う）

---

## 4. 対向コレクタとの共通ワイヤプロトコル（v1 契約）

> 本セクションは `TesroidTelemetryCollector/docs/PLAN.md` と同一契約とする。変更時は双方のバージョン（`schemaVersion`）を同期させる。

### 4.1 エンドポイントと認証フロー

1. **`GET /v1/challenge`**（登録開始時のみ）
   - レスポンス: `{ "challenge": "<base64url>", "difficulty": 18, "expiresAt": 1767078060 }`
   - Tesroid は `sha256("${challenge}:${nonce}")` の先頭 `difficulty` ビットが 0 になる `nonce` を探索する（CPU 0.5〜2 秒程度）。
2. **`POST /v1/enroll`**（オプトイン初回・鍵再生成時のみ）
   - リクエスト: `{ "challenge": "...", "nonce": "...", "publicKey": "<Ed25519 raw 32B base64url>", "appVersion": "2.4.0" }`
   - レスポンス: `{ "instanceId": "<sha256(publicKey) hex 32文字>", "enrolledAt": "<ISO8601>" }`
   - 生成した Ed25519 秘密鍵（PKCS#8 PEM または raw seed）と `instanceId` は `data/telemetry-identity.json` へ `0600` 権限・アトミック書き込み（`atomic-store.ts`）で保存する。
3. **`POST /v1/metrics`**（定期送信・セッション終了時・エラーサマリー時）
   - ヘッダー:
     - `Content-Type: application/json`
     - `X-Instance-Id: <instanceId>`
     - `X-Timestamp: <Unix秒>`
     - `X-Signature: <base64url(Ed25519.sign("${timestamp}.${rawBody}"))>`
   - レスポンス:
     - `202 Accepted`: 受理
     - `401 / 403`: 鍵未登録または失効（`revoked`）。`403` を受けた場合はローカルの自動送信を自動停止し、再試行ループに入らない。
     - `429`: レート制限超過。当該イベントを破棄しバックオフする。

### 4.2 ホワイトリスト固定ペイロード（`schemaVersion: 1`, 最大 32 KiB）

収集の解像度（10 秒粒度）と送信頻度（5 分バッチ）を分離し、走行中の電波切替や一時停滞を時系列で追跡しつつリクエスト数を抑える。

```json
{
  "schemaVersion": 1,
  "eventId": "01941234-abcd-7000-8000-123456789abc",
  "eventType": "heartbeat | metrics_batch | error_summary",
  "sentAt": "2026-12-30T06:00:00.000Z",
  "env": {
    "appVersion": "2.4.0",
    "nodeMajor": 22,
    "osPlatform": "linux",
    "osArch": "x64",
    "inDocker": true,
    "transportMode": "both",
    "relayEnabled": true,
    "turnConfigured": true,
    "deviceGateEnabled": true,
    "encoderBackend": "vaapi",
    "encoderFallbackCount": 0
  },
  "samples": [
    {
      "ts": "2026-12-30T05:55:10.000Z",
      "transportPath": "webrtc_relay_p2p",
      "streamingState": "LIVE",
      "fps": 59.1,
      "minFps": 54.0,
      "rttMs": 32.4,
      "bitrateKbps": 2180,
      "droppedFrames": 0,
      "decoderErrors": 0,
      "signedDriftMs": -6.2,
      "playbackStallCount": 0
    }
  ],
  "error": {
    "category": "webrtc_ice_failed | encoder_fallback | cdp_disconnect | unhandled_exception",
    "code": "ICE_TIMEOUT",
    "stackTopFrame": "server/src/interfaces/transport/werift-peer-adapter.ts:142",
    "occurrences": 3
  }
}
```

- `heartbeat`（待機中 / STANDBY）: **6 時間に 1 回**（`env` のみ、`samples` / `error` は省略）。
- `metrics_batch`（配信中 / ACTIVE）: 既存 WS `0x14` の **10 秒ウィンドウ** を 1 サンプルとしてローカル配列へ蓄積し、**5 分ごと**（通常 30 サンプル・最大 60 サンプル/バッチ）にまとめて 1 POST 送信する。セッション終了時および重大エラー発生時は残バッファを即時フラッシュする。
- `error_summary`: 重大エラー発生時、同一 `(category, code, stackTopFrame)` は 10 分間に 1 回へ集約して送信（`env` + `error`、`stackTopFrame` はプロジェクト内相対パスと行番号のみに正規化し、ユーザー環境パスは除去）。

---

## 5. モジュール設計（DDD 境界）

| 層 | 配置パス | 責務 |
| :--- | :--- | :--- |
| **Shared（純粋型・検証）** | `shared/src/telemetry/report-schema.ts` | `TelemetryReportPayload` 型定義、ホワイトリスト構築関数、サイズ上限（32 KiB・最大 60 サンプル/バッチ）検証、スタックフレーム正規化 |
| **Domain（純粋ロジック・Port）** | `server/src/domains/observability/telemetry-reporter-ports.ts` | `TelemetryIdentityStorePort`, `TelemetryHttpClientPort`, `TelemetryPowSolverPort` 定義 |
| **Domain（制御・レート制限）** | `server/src/domains/observability/telemetry-reporter.ts` | 同意状態判定（`DO_NOT_TRACK` 優先）、初回登録オーケストレーション、10 秒サンプルの 5 分バッチ蓄積・即時フラッシュ、重複排除（10 分窓）・日次上限（400 件）・プレビュー生成・鍵リセット |
| **Infra（暗号・PoW・永続化・HTTP）** | `server/src/infra/telemetry-crypto.ts` | `node:crypto` による Ed25519 鍵生成・署名、SHA-256 PoW ソルバー |
| **Infra（ストア・HTTP）** | `server/src/infra/telemetry-identity-store.ts` | `atomic-store.ts` 経由での鍵保存・読み込み・削除（`0600`） |
| **Infra（HTTP クライアント）** | `server/src/infra/telemetry-http-client.ts` | `fetch`（3 秒タイムアウト、fail-open、User-Agent 最小化） |
| **Infra（環境変数）** | `server/src/infra/env.ts` | `TELEMETRY_REPORTING_ENABLED`（既定未設定＝UI 委譲、`false` で強制停止）、`TELEMETRY_ENDPOINT_URL`（既定公式エンドポイント、空文字で強制停止）、`DO_NOT_TRACK` |
| **Interfaces（REST API）** | `server/src/interfaces/http/telemetry-report-routes.ts` | `GET /api/telemetry/reporting/status`, `PUT /api/telemetry/reporting`, `GET /api/telemetry/reporting/preview`, `POST /api/telemetry/reporting/reset-id` |
| **Client（設定 UI）** | `client/src/ui/`（設定パネル内タブ） | オプトイントグル（既定 OFF）、送信内容プレビュー表示、匿名 ID リセットボタン、プライバシー説明リンク |

---

## 6. フェーズ計画（SDD / DDD / TDD）

| フェーズ | 到達点 | 主な成果物・テスト観点 |
| :--- | :--- | :--- |
| **Phase 0（仕様確定）** | 仕様書・AC・プロトコル契約の確定 | `docs/plans/011-anonymous-telemetry-reporting.md`（本書）、`docs/specs/08-observability.md`（AC-17〜AC-22 追記）、`docs/specs/07-ui-hud-settings.md`（AC-34 追記）、`docs/specs/09-deploy-infra.md`（環境変数追記） |
| **Phase 1（純粋ロジック & Domain TDD）** | 外部 I/O ゼロでスキーマ・暗号・レート制限を完全検証 | `shared/src/telemetry/report-schema.ts`, `server/src/infra/telemetry-crypto.ts`, `server/src/domains/observability/telemetry-reporter*.ts`。Port フェイクのみで `1 AC = 1 describe` の単体テスト（ホワイトリスト検証・パス正規化・PoW・Ed25519 署名・重複排除・日次上限・`DO_NOT_TRACK=1`・`403` 自動停止） |
| **Phase 2（Infra & HTTP API 統合）** | サーバー側の永続化・API・実イベント連携 | `telemetry-identity-store.ts`, `telemetry-http-client.ts`, `telemetry-report-routes.ts`, `server/src/app/` 結線。ローカル模擬 HTTP サーバーに対する結合テスト（登録→署名送信→鍵リセット→タイムアウト時 fail-open 検証） |
| **Phase 3（設定 UI & ドキュメント）** | 車載 / スマホから安全に ON/OFF・プレビュー可能化 | 設定画面トグル＋プレビューモーダル＋匿名 ID リセット（ネイティブ `confirm`/`<select>`・`localStorage` 不使用ルール厳守）。`docs/wiki/` にテレメトリのプライバシーポリシーと収集項目一覧を追加 |
| **Phase 4（対向コレクタ結合検証）** | `TesroidTelemetryCollector` との実疎通確認 | ローカル Wrangler（D1）＋自宅 Docker コレクタに対し、Tesroid 開発インスタンスから登録→heartbeat→metrics_batch（10 秒サンプル展開）→error_summary→revocation の E2E 検証 |

---

## 7. 受け入れ条件（仕様書 08 / 07 へ追記予定の AC 案）

- **AC-17（既定 OFF・`DO_NOT_TRACK` 優先・外部通信ゼロ）**: 既定状態および `DO_NOT_TRACK=1` / `TELEMETRY_REPORTING_ENABLED=false` 時は鍵生成・PoW・HTTP 送信が一切発生しない。
- **AC-18（ホワイトリスト構築・機密非混入・パス正規化）**: ペイロードに許可フィールド以外が含まれず、32 KiB 上限・最大 60 サンプル/バッチを超過しない。スタックトレースから絶対パス・IP・ドメイン・トークンが完全に除外される。
- **AC-19（オプトイン登録・Ed25519 署名・匿名 ID リセット）**: 有効化時に PoW 解決→公開鍵登録が行われ、以降のリクエストに有効な `X-Instance-Id` / `X-Timestamp` / `X-Signature` が付与される。リセット操作でローカル鍵が破棄され新 ID が再発行される。
- **AC-20（バッチ送信・重複排除・日次上限・`403` 自動停止）**: 配信中は 10 秒サンプルが 5 分ごと（およびセッション終了時）に `metrics_batch` として送信され、同一エラー指紋は 10 分以内に再送されず、1 日 400 件を超えたイベントは破棄される。コレクタから `403`（失効）を受信した場合は自動送信を停止する。
- **AC-21（fail-open・非ブロッキング）**: コレクタが応答不能・タイムアウト・500 エラーを返しても例外が伝播せず、Tesroid 本体の配信・セッション制御に影響しない。
- **AC-22（送信内容プレビュー API・認証境界）**: `GET /api/telemetry/reporting/preview` が次回送信相当の JSON を外部送信なしで返却し、外部 IP からの無認証アクセスは `401` で拒否される。
- **仕様 07 AC-35（設定 UI）**: 設定画面「品質メトリクス」タブから匿名テレメトリ送信の ON/OFF、送信内容プレビュー確認、匿名 ID のリセットが可能で、設定値はサーバー側設定ストアに保存される（`localStorage` 不使用）。
- **仕様 09 AC-12（環境変数）**: `TELEMETRY_REPORTING_ENABLED` / `TELEMETRY_ENDPOINT_URL` / `DO_NOT_TRACK` の厳密パースと、`DO_NOT_TRACK=1`・`false`・空 URL 時の強制停止。

---

## 8. 品質ゲート（各 Phase 完了条件）

- `npm run check`（Biome + TypeScript 型チェック）がエラーゼロ。
- `npm test`（`test/guardrails/invariants.test.ts` を含む全テスト）が PASS。
- `npm run build` が成功。
- 既存の `server/src/domains/streaming`・`encoder`・`browser` および `client/src/media` への破壊的変更ゼロ。
