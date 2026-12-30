---
title: 匿名テレメトリとプライバシーポリシー
description: Tesroid v3.0 のオプトイン匿名テレメトリ自動送信（既定 OFF）の送信項目・非送信情報・プレビュー確認・環境変数による強制停止方法を説明します。
---

# 匿名テレメトリとプライバシーポリシー

Tesroid v3.0.0 以降では、実環境でのエンコーダ互換性・配信品質・エラー傾向を把握し開発に活かすための **オプトイン匿名テレメトリ送信機能** を備えています。

## 基本方針（プライバシー・バイ・デザイン）

1. **既定完全 OFF（オプトイン）**:
   初期状態では無効（`enabled: false`）です。設定画面「品質メトリクス」タブから明示的に有効化するまで、鍵生成・PoW 計算・外部 HTTP 通信は一切行われません。
2. **ホワイトリスト固定スキーマ**:
   生ログや `.env` をマスクして送るのではなく、許可された列挙子・数値・正規化済みコードのみで構成された固定 JSON（`schemaVersion: 1`、最大 32 KiB）だけを送信します。
3. **透明性（ドライラン / プレビュー）**:
   設定画面の「送信内容プレビュー」ボタン（または `GET /api/telemetry/reporting/preview`）から、次回送信相当の JSON を外部通信なしでいつでも確認できます。
4. **完全非同期・fail-open**:
   送信タイムアウトは 3 秒で、閉域網やコレクタ停止時でも配信・UI・サーバー起動に一切影響しません。
5. **いつでも停止・匿名 ID リセット可能**:
   設定画面からいつでも OFF にでき、「匿名 ID リセット」でローカルの Ed25519 鍵（`data/telemetry-identity.json`）を破棄して新しい匿名 ID を再発行できます。

## 送信される情報（ホワイトリスト）

- **環境情報（`env`）**:
  - `appVersion`（Tesroid バージョン）, `nodeMajor`, `osPlatform`, `osArch`, `inDocker`
  - `transportMode`（`ws` / `both` / `webrtc`）, `relayEnabled`, `turnConfigured`, `deviceGateEnabled`
  - `encoderBackend`（`nvenc` / `vaapi` / `qsv` / `videotoolbox` / `libx264` / `unknown`）, `encoderFallbackCount`
- **10 秒品質サンプルバッチ（`metrics_batch`、配信中 5 分ごと・最大 60 サンプル）**:
  - `ts`, `transportPath`, `streamingState`, `fps`, `minFps`, `rttMs`, `bitrateKbps`, `droppedFrames`, `decoderErrors`, `signedDriftMs`, `playbackStallCount`
- **エラーサマリー（`error_summary`、同一エラーは 10 分間に 1 回集約）**:
  - `category`（許可された列挙子のみ）, `code`（正規化済みエラーコード）, `stackTopFrame`（リポジトリ内相対パスと行番号のみ）, `occurrences`
- **待機中ハートビート（`heartbeat`、6 時間に 1 回）**:
  - `env` のみ

## 一切送信されない情報

- IP アドレス、ホスト名、公開ドメイン（`PUBLIC_ORIGIN`）
- 認証 PIN、セッショントークン、Cookie、TURN 資格情報、トンネルトークン
- Chrome 内の閲覧 URL、ページタイトル、画面フレーム、入力操作履歴
- ユーザーディレクトリの絶対パス（`/Users/...`, `/home/...` 等）

## 環境変数による強制無効化

管理者が環境単位で完全に無効化したい場合は、以下のいずれかを指定してください（UI 設定より優先されます）。

| 環境変数 | 説明 |
| :--- | :--- |
| `DO_NOT_TRACK=1` | 匿名テレメトリを無条件で強制停止（最優先） |
| `TELEMETRY_REPORTING_ENABLED=false` | 匿名テレメトリを強制停止 |
| `TELEMETRY_ENDPOINT_URL=`（空文字） | 送信先を未設定扱いとして強制停止（既定: 公式 HTTPS エンドポイント） |
