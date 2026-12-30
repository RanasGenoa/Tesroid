# Tesroid BYO External Relay Worker（任意アドオン・参考テンプレート）

Tesroid の **選択式 WebRTC トランスポート（Plan 010 Phase 3）** 向けに、**自宅ルーターのポート開放ゼロ・自宅グローバル IP 非公開・Cloudflare CDN 規約非抵触** を実現するための、利用者自身のアカウントへデプロイする薄い BYO（Bring Your Own）リレーテンプレートです。

> [!TIP]
> **初めて導入する方・NAS（TrueNAS / UGREEN / QNAP / Synology 等）ユーザーの方へ**:
> Windows PowerShell でのトークン生成、`npx wrangler` 初回デプロイ時の `workers.dev` サブドメイン登録、NAS GUI への環境変数転記、時限 TURN（Cloudflare Realtime TURN）の設定手順、品質統計タブでの確認方法まで網羅した **[Cloudflare Workers + WebRTC 完全導入ガイド](../../docs/CLOUDFLARE_WEBRTC_GUIDE.md)** をご覧ください。

> [!NOTE]
> - Tesroid プロジェクト公式の共有リレー／共有 TURN サーバーは提供していません（完全 BYO 原則）。
> - 本 Worker が中継するのは **フロントエンド HTML/JS・認証・ペアリング・WebRTC シグナリング（数 KB の軽量 HTTPS RPC）のみ** です。映像・音声ストリームは承認後の **WebRTC DataChannel**（テスラ車載ブラウザは BYO-TURN 経由が必須／PC・スマホ等は P2P 直結可）でやり取りされ、本 Worker を一切通過しません。
> - Durable Object は **WebSocket Hibernation API** を採用しているため、通信していないアイドル時の稼働時間（GB-秒）消費を抑え、Cloudflare Workers Free プラン（13,000 GB-秒/日）でも余裕をもって 24 時間常時運用できます。

## 動作アーキテクチャ

```text
[ Tesla 車載ブラウザ ]
   ├──(1) HTTPS: 画面表示・デバイス認証・PIN・POST /api/webrtc/signal
   │        ▼
   │  [ あなたの Cloudflare Worker + Durable Object (本テンプレート) ]
   │        ▲  (外向き WSS: Authorization: Bearer <WEBRTC_RELAY_TOKEN>)
   │  [ 自宅 Tesroid (app.inject() へ透過注入・ポート開放不要) ]
   │
   └──(2) 認証通過後: WebRTC DataChannel（映像・音声・タッチ / 車載は BYO-TURN 必須・PC等は P2P 可）
```

## クイックデプロイ手順

> [!NOTE]
> **事前準備（手元の PC 側のみ）**: **Node.js 22 LTS 以上（最低 18+）** が必要です（[nodejs.org](https://nodejs.org/) から Windows は `.msi`、macOS は `.pkg` または `brew install node`、Linux はパッケージマネージャ等で導入後、`node -v` / `npx -v` を確認）。

### 方法 A: 自動セットアップスクリプト（おすすめ・macOS / Windows / Linux 共通）

ログイン確認・Worker デプロイ・64 文字トークン生成・シークレット登録・Cloudflare Realtime TURN Key の組み込み・`.env` / NAS GUI 用 7 変数スニペットの生成まで 1 コマンドで完了します：

```bash
cd deploy/relay-worker
node setup.mjs
```

### 方法 B: 手動で 1 つずつ実行する場合（CLI 向け要点）

1. **共有シークレット（`WEBRTC_RELAY_TOKEN`）を生成**
   ```bash
   # macOS / Linux
   openssl rand -hex 32
   ```
   （Windows PowerShell 用の生成コマンドは [完全導入ガイド](../../docs/CLOUDFLARE_WEBRTC_GUIDE.md) を参照）
2. **Cloudflare へログインし、Worker をデプロイしてからシークレットを登録**
   ```bash
   cd deploy/relay-worker
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put WEBRTC_RELAY_TOKEN
   ```
   - 初回 `deploy` 時に `workers.dev` サブドメイン名を求められたら任意の英数字サブドメイン名を入力します（無料 SSL 自動発行）。
   - `WEBRTC_RELAY_TOKEN` 未設定の初回デプロイ直後は `503`（fail-closed）で安全に拒否されます。デプロイ後に発行された URL（`https://<your-worker>.<your-subdomain>.workers.dev`）を控えます。
3. **自宅 Tesroid の `.env`（または NAS GUI の環境変数）に 7 変数を設定して再起動**
   ```dotenv
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<your-worker>.<your-subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<手順 1 で生成した同じシークレット>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]

   # テスラ車載接続に必須（デバイス認証 ON 必須）: 時限 TURN 自動発行（自前 coturn を使う場合は WEBRTC_ICE_SERVERS へ記載）
   WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
   WEBRTC_TURN_API_TOKEN=<TURN API Token>
   WEBRTC_TURN_TTL_SECONDS=3600
   ```
   - `WEBRTC_SIGNALING_URL` と `WEBRTC_RELAY_TOKEN` のどちらかが欠けている場合、自宅 Tesroid は fail-closed により外向き接続を開始しません。
   - `TRANSPORT_MODE=both` にすると、LAN / 直結時の WebSocket と外部リレー経由の WebRTC（`?transport=webrtc`）を併用できます。外部リレー経由のみで運用する場合は `TRANSPORT_MODE=webrtc` を推奨します。

## セキュリティ運用上の必須事項

- **デバイス認証ゲートを必ず有効化**: `enabled: true` にしておくと、未承認の端末が Worker URL へアクセスしても自宅 Tesroid が `401` で即時遮断し、Answer SDP（ICE candidate＝自宅 IP）を一切返却しません。時限 TURN（`WEBRTC_TURN_API_*`）は **デバイス認証 ON かつ承認済み端末時のみ呼び出される安全設計** のため、テスラ車載ブラウザ接続にはデバイス認証 ON が必須です。
- **シークレットの取り扱い**: `WEBRTC_RELAY_TOKEN` や `WEBRTC_TURN_API_TOKEN` を `wrangler.toml` や Git にコミットしないでください。
