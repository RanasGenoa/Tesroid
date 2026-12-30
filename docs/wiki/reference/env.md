---
title: 環境変数リファレンス
description: Tesroid コンテナ（.env / Docker Compose / NAS GUI）で利用できる全主要環境変数の一覧と既定値・設定例です。
---

# 環境変数リファレンス

Tesroid の起動設定は `.env` または Docker Compose / NAS GUI の `environment` で指定します。

## 基本・GPU・エンコーダ設定

| 変数名 | 既定値 | 説明 |
| :--- | :--- | :--- |
| `COMPOSE_PROFILES` | `cpu` | Docker Compose の GPU プロファイル（`vaapi`: Linux Intel/AMD / `nvidia`: Linux・Windows WSL2 NVIDIA / `cpu`: GPU なし） |
| `TESROID_PORT` | `9001` | ホスト側に公開する HTTP / WebSocket ポート（`docker-compose.yml` 用） |
| `PORT` | `8080` | コンテナ内部の待受ポート（`network_mode: host` 時はそのままホストポートになります） |
| `ENCODER_MODE` | `auto` | エンコーダ動作モード（`auto`: NVENC → VAAPI 優先・不可時 `libx264` 自動降格 / `nvenc` / `vaapi` / `software`） |
| `VAAPI_DEVICE` | *(自動検出)* | VAAPI レンダーノード（未指定時は `/dev/dri/renderD*` から自動選択） |
| `LIBVA_DRIVER_NAME` | *(自動判定)* | VAAPI ドライバ名（空または `auto` で自動判定。手動指定例: `iHD` / `i965` / `radeonsi`） |

## ネットワーク・WebRTC・リレー・TURN 設定

| 変数名 | 既定値 | 説明 |
| :--- | :--- | :--- |
| `TRANSPORT_MODE` | `ws` | トランスポート方式（`ws`: WebSocket のみ / `webrtc`: WebRTC DataChannel のみ / `both`: 併用・`?transport=webrtc` で切替可） |
| `WEBRTC_SIGNALING_URL` | *(空)* | 方式 3（BYO 外部リレー）の接続先 WSS URL（例: `wss://<worker>.<subdomain>.workers.dev/_relay/connect`）。`WEBRTC_RELAY_TOKEN` と双方設定時のみ有効 |
| `WEBRTC_RELAY_TOKEN` | *(空)* | 外部リレー Worker と共有するランダムシークレット（64 文字 hex 推奨） |
| `WEBRTC_ICE_SERVERS` | *(空)* | WebRTC 用 STUN / TURN サーバーの JSON 配列（例: `[{"urls":"stun:stun.l.google.com:19302"}]`） |
| `WEBRTC_TURN_API_URL` | *(空)* | 方式 4 の時限 TURN クレデンシャル自動発行 API URL（Cloudflare Realtime TURN 等）。**テスラ車載で WebRTC を利用する場合は必須**（自前 `coturn` を `WEBRTC_ICE_SERVERS` に設定する場合を除く）。**デバイス認証 ON かつ承認済み端末時のみ呼び出し** |
| `WEBRTC_TURN_API_TOKEN` | *(空)* | `WEBRTC_TURN_API_URL` の Bearer API Token（テスラ車載の WebRTC 利用時は `WEBRTC_TURN_API_URL` とペアで必須） |
| `WEBRTC_TURN_TTL_SECONDS` | `3600` | 時限 TURN クレデンシャルの有効秒数（既定 3600 秒・メモリキャッシュは TTL の半分まで） |
| `TRUST_PROXY` | `false` | リバースプロキシ配下の認証 IP レート制限用実 IP 解決（`false` / `loopback`: 同一ホスト・`network_mode: host` のプロキシ / `true`: ブリッジ経由・別ネットワーク・VPS 中継。`true` 時は `ports` を `127.0.0.1` 限定または FW で `9001` を遮断すること） |
| `TUNNEL_TOKEN` | *(空)* | Cloudflare Tunnel コネクタ用トークン（**非推奨・互換検証用**。Cloudflare CDN 動画配信規約の制限対象） |

## 運用・ログ・システム設定

| 変数名 | 既定値 | 説明 |
| :--- | :--- | :--- |
| `DATA_DIR` | `/data` | コンテナ内の永続データ保存先ディレクトリ |
| `DISPLAY` | `:99` | 仮想 X11 ディスプレイ番号 |
| `LOCALE` | `ja-JP` | ブラウザ UI のロケール |
| `TZ` | `Asia/Tokyo` | コンテナのタイムゾーン |
| `BUFFER_HOLD_EXPIRE_MINUTES` | `10` | Buffer-Hold 状態の有効期限（分） |
| `TELEMETRY_LOG_DIR` | `${DATA_DIR}/telemetry` | 詳細テレメトリ JSONL の保存先ディレクトリ |
| `TESROID_LOG_DIR` | *(空)* | 構造化イベントログの日次 JSONL 保存先（例: `/data/logs`。未指定時は無効、UTC 日付ローテーション・14 日超自動削除） |
| `DO_NOT_TRACK` | *(未設定)* | `1` または `true` で匿名テレメトリ自動送信を無条件で強制停止（UI 設定より優先。詳細は[匿名テレメトリとプライバシーポリシー](./telemetry.md)） |
| `TELEMETRY_REPORTING_ENABLED` | *(未設定＝UI 委譲)* | `false` または `0` で匿名テレメトリ自動送信を強制停止（既定 OFF・オプトイン） |
| `TELEMETRY_ENDPOINT_URL` | *(公式 HTTPS エンドポイント)* | 匿名テレメトリ送信先 URL（HTTPS のみ）。空文字 `""` を指定すると送信先未設定として強制停止 |
| `ALLOW_FILE_URL` | `false` | コンテナ内マウントのローカルメディア / HTML プレイヤー向けに `file://` URL を許可するか（`true` / `1` で有効） |
