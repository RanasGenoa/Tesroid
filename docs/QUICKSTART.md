# クイックスタート（ここだけ見れば OK）

**ビルド不要・自宅ルーターのポート開放不要・自宅 IP 非公開** で確実にテスラ車載ブラウザへ接続できる **方式 3（WebRTC + Cloudflare Workers + Cloudflare Realtime TURN）** を使い、**Linux / NAS（Docker GUI）/ Windows** の 3 環境別に最短で導入する手順です。

> [!WARNING]
> **テスラ車載ブラウザでは TURN リレー設定が必須です**
> 実車検証の結果、テスラ車載ブラウザは **固定回線 Wi-Fi・スマホテザリング・プレミアムコネクティビティのいずれでも車載 OS 側のネットワーク制約により P2P 直結できないケースがある** ため、本ガイドでは最初から **Cloudflare Realtime TURN（月 1,000 GB 無料・クレカ登録必要・自動停止非対応）** と **デバイス認証 ON（必須）** を標準構成とします。クレカ不要・従量リスクゼロの構成をご希望の場合は、方式 1（WebSocket + 自宅ポート開放）・自前 `coturn`・VPS 中継をご利用ください。

> [!NOTE]
> **Linux / NAS / Windows の切り替えタブ・全文検索付きで読みやすい版** は **[オンラインヘルプ（Wiki）のクイックスタート](https://ranasgenoa.github.io/Tesroid/latest/quickstart)** をご覧ください（本ファイルは GitHub / オフライン・過去タグ時点の参照用 Markdown です）。

> [!TIP]
> **他のネットワーク方式を使いたい場合**（全 4 方式 ＋ VPS 応用）:
> - **方式 1**: WebSocket + 自宅ポート開放（完全セルフホスト）➔ [オンラインヘルプ（方式 1）](https://ranasgenoa.github.io/Tesroid/latest/network/selfhost-ws)
> - **方式 2**: WebRTC + 自宅ポート開放（完全セルフホスト）➔ [オンラインヘルプ（方式 2）](https://ranasgenoa.github.io/Tesroid/latest/network/selfhost-webrtc)
> - **方式 3**: WebRTC + Cloudflare Workers + TURN（本ページの標準構成）➔ 詳細: [docs/CLOUDFLARE_WEBRTC_GUIDE.md](CLOUDFLARE_WEBRTC_GUIDE.md)
> - **方式 4**: TURN リレー詳細（Cloudflare TURN / 自前 `coturn`）➔ [オンラインヘルプ（方式 4）](https://ranasgenoa.github.io/Tesroid/latest/network/turn-relay)
> - **比較・VPS 応用**: [4 つのネットワーク方式の選び方（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/network/) / [docs/NETWORK.md](NETWORK.md)

---

## 事前に用意するもの

1. **サーバー側（`x86_64` のみ）**: Linux / Docker 対応 NAS / Windows 10・11（Docker Desktop + WSL2）。メモリ 2 GB 以上推奨。
2. **手元の PC（初回 Worker デプロイ用）**: Windows / macOS / Linux のいずれかで **Node.js 22 LTS 以上**（最低 18+）が動く環境（`git` 不要）。
3. **Cloudflare アカウント**: [dash.cloudflare.com](https://dash.cloudflare.com/)（Cloudflare Realtime TURN を使うため **支払い方法の登録が必要**。月 1,000 GB 無料・超過分 $0.05/GB・自動停止非対応）。

---

## Step 1-A: Cloudflare Realtime TURN Key を作成する（テスラ接続に必須）

最初に Cloudflare ダッシュボードで TURN Key を作っておくと、次の Step 1-B の自動セットアップスクリプト（`node setup.mjs`）で **7 つの環境変数をすべて一括生成** できます。

1. [Cloudflare ダッシュボード](https://dash.cloudflare.com/) の左メニューから **「Realtime」**（または **「Calls」**）➔ **「TURN Keys」** を開きます（初回のみ支払い方法の登録が必要です）。
2. **「Create TURN Key」** をクリックし、任意の名前（例: `tesroid-turn`）で作成します。
3. 作成直後に表示される **TURN Key ID**（`<TURN_KEY_ID>`）と **API Token**（`<TURN_API_TOKEN>`。※作成時の 1 回しか表示されません）を控えます。

> [!CAUTION]
> Cloudflare Realtime TURN は自動停止非対応のため、悪用防止として **Step 3 のデバイス認証 ON が必須** です（OFF のままでは TURN API が呼ばれません）。

---

## Step 1-B: Cloudflare Worker をデプロイする（全環境共通・手元の PC）

### 0. 手元の PC に Node.js をインストールする（必須・初回のみ）

Worker のデプロイツール（`wrangler`）と自動セットアップスクリプトは **Node.js 22 LTS 以上（最低 18+）** が必要です（NAS／サーバー側への導入は不要です）。

- **Windows**: [nodejs.org](https://nodejs.org/) から LTS 版インストーラー（`.msi`）を導入し、**PowerShell を開き直し** ます。
- **macOS**: [nodejs.org](https://nodejs.org/) の LTS 版インストーラー（`.pkg`）または `brew install node` で導入します。
- **Linux**: パッケージマネージャまたは [nodejs.org](https://nodejs.org/) の手順で Node.js 22 LTS を導入します。
- 確認コマンド: `node -v` と `npx -v` が表示されれば OK です。

### 1. `deploy/relay-worker` を取得する（`git` 不要でも OK）

- GitHub 右上 **「Code」➔「Download ZIP」** で展開し、`deploy/relay-worker` フォルダを開きます（`git clone https://github.com/RanasGenoa/Tesroid.git` でも可）。

### 方法 A: 自動セットアップスクリプトで一括実行する（おすすめ・OS 共通）

macOS / Windows / Linux すべて同じ 1 コマンドで、ログイン確認・デプロイ・トークン生成・シークレット登録・Step 1-A の TURN Key 組み込み・コピペ用 **7 変数** の出力まで自動完了します：

```bash
cd deploy/relay-worker
node setup.mjs
```

> [!TIP]
> 初回デプロイ時のみ `workers.dev` サブドメイン名の入力を求められます（`y/n` ではなく推測されにくい任意の英数字名を入力）。最後のプロンプトで Step 1-A の TURN Key ID / API Token を入力すると、Step 2 にそのまま貼れる **7 変数** が表示されます。

### 方法 B: 手動で 1 つずつ実行する場合

1. **共有シークレット（`WEBRTC_RELAY_TOKEN`）を生成してメモへ控える**:
   - **macOS / Linux**:
     ```bash
     openssl rand -hex 32
     ```
   - **Windows (PowerShell)**:
     ```powershell
     $bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
     ```
2. **`deploy/relay-worker` でログイン・デプロイ・シークレット登録を順に実行**:
   ```bash
   cd deploy/relay-worker
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put WEBRTC_RELAY_TOKEN
   ```
   > [!IMPORTANT]
   > - 初回 `npx wrangler deploy` で `workers.dev` サブドメインを聞かれたら、`y/n` ではなく **推測されにくい任意の英数字名** を入力してください（無料・独自ドメイン不要）。
   > - `cf` CLI の案内が出ても `npx wrangler` のままで問題ありません。
   > - `npx wrangler secret put WEBRTC_RELAY_TOKEN` は初回 `deploy` 後に実行し、手順 1 の 64 文字トークンを貼り付けます。
3. **表示された URL から 2 つを控える**:
   - **ブラウザで開く URL**: `https://<worker>.<subdomain>.workers.dev`
   - **サーバー側 `WEBRTC_SIGNALING_URL`**: `wss://<worker>.<subdomain>.workers.dev/_relay/connect`

---

## Step 2: 実行環境を選んで Tesroid を起動する

お使いの環境（**A: Linux / B: NAS / C: Windows**）のセクションだけ実施してください。

> [!NOTE]
> **既存の Tesroid 環境（v2.x / VPS 等）から切り替える場合**
> - **イメージと `docker-compose.yml` の両方を v3.0 最新版へ更新してください**（`git pull` または最新 `docker-compose.yml` の再取得＋`docker compose pull`）。v2.x 時代の古い `docker-compose.yml` には `TRANSPORT_MODE` / `WEBRTC_*` の転送定義がないため、`.env` に追記してもコンテナへ渡らず `HOME_OFFLINE` になります。
> - すでに `.env` がある場合は上書きせず、Step 1-B の 7 変数を追記して `docker compose up -d` でコンテナを再作成してください（`restart` では環境変数が反映されません）。
> - 既存の LAN / VPS（nginx）経由の WebSocket 接続も併用したい場合は `TRANSPORT_MODE=both` を指定します。

### A. Linux（Ubuntu / Debian / ミニ PC）

1. Intel / AMD GPU を使う場合は `/dev/dri` とユーザー権限を確認します（NVIDIA GPU は NVIDIA Container Toolkit を事前導入）：
   ```bash
   ls -la /dev/dri
   sudo usermod -aG render,video,docker "$USER"
   # 権限反映のため一度ログアウト＆再ログイン
   ```
2. Step 1-B で `deploy/relay-worker` に移動している場合は、リポジトリルート（`docker-compose.yml` がある場所）へ戻ってから `.env` を作成します（方法 A の `setup.mjs` で出力された 7 行をそのまま貼り付けられます。`COMPOSE_PROFILES` は Intel/AMD=`vaapi`、NVIDIA=`nvidia`、GPU なし=`cpu`）：
   ```bash
   # Step 1-B から続けて実行する場合（deploy/relay-worker からルートへ戻る）
   cd ../..
   cat <<'EOF' > .env
   COMPOSE_PROFILES=vaapi
   TESROID_PORT=9001
   ENCODER_MODE=auto
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Step 1-B の 64 文字トークン>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
   WEBRTC_TURN_API_TOKEN=<Step 1-A の API Token>
   WEBRTC_TURN_TTL_SECONDS=3600
   EOF
   chmod 600 .env
   ```
3. 起動してヘルスチェックと Worker リレー接続ログ（`webrtc_relay_lifecycle` で `phase: "connected"`）を確認します（初回のみ Chrome 自動取得に 1〜2 分かかります）：
   ```bash
   docker compose up -d
   curl -s http://127.0.0.1:9001/api/health
   docker logs tesroid 2>&1 | grep webrtc_relay | tail -n 5
   ```

### B. NAS（TrueNAS SCALE / UGREEN / QNAP / Synology）

NAS の Docker GUI（Install via YAML / Compose / Container Station / Portainer）で新規プロジェクトを作成し、以下を貼り付けます（Intel iGPU 非搭載 NAS は `devices:` を削除）。機種別の詳細は [NAS 別ガイド（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/nas/) を参照してください。

```yaml
services:
  tesroid:
    image: ghcr.io/ranasgenoa/tesroid:latest
    platform: linux/amd64
    container_name: tesroid
    init: true
    restart: unless-stopped
    shm_size: "1g"
    ports:
      - "9001:8080"
    devices:
      - /dev/dri:/dev/dri
    environment:
      ENCODER_MODE: "auto"
      TRANSPORT_MODE: "webrtc"
      WEBRTC_SIGNALING_URL: "wss://<worker>.<subdomain>.workers.dev/_relay/connect"
      WEBRTC_RELAY_TOKEN: "<Step 1-B の 64 文字トークン>"
      WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.l.google.com:19302"}]'
      WEBRTC_TURN_API_URL: "https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers"
      WEBRTC_TURN_API_TOKEN: "<Step 1-A の API Token>"
      WEBRTC_TURN_TTL_SECONDS: "3600"
    volumes:
      - tesroid-data:/data

volumes:
  tesroid-data:
```

> [!TIP]
> - 搭載メモリに余裕のある NAS（8 GB 以上）では `shm_size: "2g"` に増やしても問題ありません。
> - GUI の Key / Value フォームに個別入力する場合、`WEBRTC_ICE_SERVERS` の Value 欄には外側の `'...'` を付けず `[{"urls":"stun:stun.l.google.com:19302"}]` と入力してください。

プロジェクトを起動し、コンテナログに `webrtc_relay_lifecycle`（`phase: "connected"`）が出ていることを確認してください。

### C. Windows 10 / 11（Docker Desktop for Windows）

> [!NOTE]
> Windows PC はスリープや Windows Update で切断されやすいため、24 時間常時運用には Linux / NAS を推奨します。

1. PowerShell で Docker Desktop の WSL2 バックエンドが有効か確認します（NVIDIA GPU 利用時は最新ドライバ＋`docker run --rm --gpus all ubuntu:24.04 nvidia-smi` を確認し、`COMPOSE_PROFILES=nvidia` に変更）：
   ```powershell
   docker info --format "{{.OSType}} / {{.KernelVersion}}"
   ```
2. Step 1-B で `deploy/relay-worker` に移動している場合は、リポジトリルート（`docker-compose.yml` がある場所）へ戻ってから BOM なし UTF-8 の `.env` を作成します（方法 A の `setup.mjs` で出力された 7 行をそのまま貼り付けられます）：
   ```powershell
   # Step 1-B から続けて実行する場合（deploy/relay-worker からルートへ戻る）
   cd ../..
   $envText = @"
   COMPOSE_PROFILES=cpu
   TESROID_PORT=9001
   ENCODER_MODE=auto
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Step 1-B の 64 文字トークン>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
   WEBRTC_TURN_API_TOKEN=<Step 1-A の API Token>
   WEBRTC_TURN_TTL_SECONDS=3600
   "@ -replace "`r`n", "`n"
   [System.IO.File]::WriteAllText((Join-Path (Get-Location) ".env"), ($envText.TrimEnd() + "`n"), (New-Object System.Text.UTF8Encoding($false)))
   ```
3. 起動してヘルスチェックと Worker リレー接続ログ（`webrtc_relay_lifecycle` で `phase: "connected"`）を確認します：
   ```powershell
   docker compose up -d
   curl.exe -s http://127.0.0.1:9001/api/health
   docker logs tesroid 2>&1 | Select-String webrtc_relay | Select-Object -Last 5
   ```

---

## Step 3: 初回 PIN 設定・デバイス認証 ON（必須）・テスラ接続

1. 手元の PC / スマホで `https://<worker>.<subdomain>.workers.dev` を開き、**半角数字 4〜8 桁の PIN** と基本設定を完了します。
2. 設定・管理コンソール ➔ **「一般・配信」** タブから **デバイス認証を ON（必須）** にし、管理用スマホの標準ブラウザで招待 QR を登録して `/pair/admin/` をブックマーク保存します（OFF のままでは TURN API が呼ばれません。詳細: [デバイス認証ガイド（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/usage/device-auth)）。
3. テスラ車載ブラウザで同じ URL を開き、管理用スマホで承認して接続します。
4. 映像が映ったら、HUD 右端の歯車アイコン ➔ **「品質統計」** タブで、テスラ車載ブラウザでは **`WebRTCリレー (TURN)`** と表示されれば導入完了です（PC / スマホ等では `WebRTCリレー (P2P)` になる場合もあります）。

> [!TIP]
> **`HOME_OFFLINE`（`Home Tesroid is not connected`）と表示される場合**:
> Worker 側は正常に動作していますが、Tesroid コンテナからの外向き接続が未確立です。v3.0 へのイメージ更新、`TRANSPORT_MODE=webrtc`（または `both`）、`WEBRTC_SIGNALING_URL` 末尾の `/_relay/connect`、`WEBRTC_RELAY_TOKEN` の一致を確認してください（詳細は **[トラブルシューティング（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/reference/troubleshooting)**）。

> [!WARNING]
> **TURN で繋がらない場合**:
> ① デバイス認証が ON かつ承認済み端末であること、② `WEBRTC_TURN_API_URL` の `<TURN_KEY_ID>` と `WEBRTC_TURN_API_TOKEN` に空白・改行がないことを確認してください。自前 `coturn` 運用等の詳細は **[方式 4: TURN リレー詳細（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/network/turn-relay)** を参照してください。

---

## アップデート方法

```bash
git pull  # ZIP 導入の場合は最新の docker-compose.yml を再取得
docker compose pull
docker compose up -d --remove-orphans
```

> [!WARNING]
> **v2.x から v3.0 へ更新する際の注意**
> v2.x 時代の古い `docker-compose.yml` には `TRANSPORT_MODE` や `WEBRTC_*` 環境変数の定義が含まれていないため、`docker compose pull` だけでは `.env` の WebRTC 設定がコンテナへ渡らず `HOME_OFFLINE` になります。必ず `docker-compose.yml` 自体も最新版へ更新してから `docker compose up -d` を実行してください。

---

## 次のステップ（オンラインヘルプ Wiki）

- **車載操作・HUD・お気に入り・Google ログイン**: [使い方ガイド（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/usage/)
- **4 つのネットワーク方式の比較**: [4 つのネットワーク方式の選び方（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/network/)
- **環境変数リファレンス**: [環境変数一覧（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/reference/env)
- **品質統計・トラブルシューティング**: [トラブルシューティング（オンラインヘルプ）](https://ranasgenoa.github.io/Tesroid/latest/reference/troubleshooting)
