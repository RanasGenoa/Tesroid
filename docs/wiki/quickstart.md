---
title: クイックスタート（推奨ルート）
description: Linux・NAS・Windows の 3 環境別に、ポート開放不要かつ無料で始められる「方式 3（WebRTC + Cloudflare Workers + STUN）」で Tesroid を導入する最短手順です。
---

# クイックスタート（ここだけ見れば OK）

このページでは、**自宅ルーターのポート開放不要・自宅グローバル IP 非公開・完全無料枠（クレカ不要）** で始められる **方式 3（WebRTC + Cloudflare Workers + STUN）** を使って、Tesroid の起動からテスラ車載ブラウザ接続までを 1 本道で案内します。

::: tip 他のネットワーク方式を使いたい場合
自宅ポート開放（方式 1: WebSocket / 方式 2: WebRTC）、P2P 不可時の TURN 追加（方式 4）、VPS 中継は [4 つのネットワーク方式の選び方](/network/) を参照してください。
:::

## 全体構成と前提条件

- **サーバー側（`x86_64` のみ）**: Linux / NAS（Docker 対応）/ Windows 10・11（Docker Desktop + WSL2）。メモリ 2 GB 以上推奨。
- **手元の PC（初回 Worker デプロイ用）**: Windows / macOS / Linux のいずれかで **Node.js 22 LTS 以上**（最低 18+）が動く環境。`git` は不要です。
- **Cloudflare 無料アカウント**: [dash.cloudflare.com](https://dash.cloudflare.com/) で作成（Workers Free プランのみならクレカ登録不要）。

```text
[Step 1] 手元の PC で Cloudflare Worker をデプロイ（URL と共有トークンを取得）
    │
    ▼
[Step 2] サーバー環境（Linux / NAS / Windows）で Tesroid を起動
    │
    ▼
[Step 3] Worker の HTTPS URL を開いて初期 PIN ＆ デバイス認証 ON
    │
    ▼
[Step 4] テスラ車載ブラウザで接続（P2P 不可時のみ 方式 4: TURN を追加）
```

---

## Step 1: Cloudflare Worker をデプロイする（全環境共通・手元の PC で実施）

NAS ユーザーも、まず手元の PC（Windows / macOS / Linux）で Worker をデプロイし、発行された値を控えます。

### 1-0. 手元の PC に Node.js をインストールする（必須・初回のみ）

Cloudflare Worker のデプロイツール（`wrangler`）と自動セットアップスクリプトは **Node.js 22 LTS 以上（最低 18+）** が必要です。まだ入っていない場合は手元の PC へ導入してください（サーバー／NAS 側へのインストールは不要です）。

- **Windows**: [Node.js 公式サイト（nodejs.org）](https://nodejs.org/) から **LTS 版インストーラー（`.msi`）** をダウンロードして実行（基本はすべて「Next」で OK）。インストール後に **PowerShell を一度閉じて開き直し** ます。
- **macOS**: [Node.js 公式サイト（nodejs.org）](https://nodejs.org/) の **LTS 版インストーラー（`.pkg`）** を実行するか、Homebrew で `brew install node` を実行します。
- **Linux（Ubuntu / Debian 等）**: パッケージマネージャまたは [nodejs.org](https://nodejs.org/) の手順で Node.js 22 LTS を導入します。

ターミナル（Windows は PowerShell、macOS はターミナル）で以下を実行し、`v18` 以上のバージョンが表示されれば準備完了です。

```bash
node -v
npx -v
```

### 1-1. `deploy/relay-worker` を取得する

- **`git` を使わない場合**: [GitHub リポジトリ](https://github.com/RanasGenoa/Tesroid) の右上 **「Code」➔「Download ZIP」** で展開し、`deploy/relay-worker` フォルダを開きます。
- **`git` を使う場合**:
  ```bash
  git clone https://github.com/RanasGenoa/Tesroid.git
  cd Tesroid/deploy/relay-worker
  ```

### 方法 A: 自動セットアップスクリプトで一括実行する（おすすめ・OS 共通）

`deploy/relay-worker` フォルダで **OS 共通の 1 コマンド** を実行すると、Cloudflare ログイン確認・Worker デプロイ・64 文字トークン生成・シークレット登録・`.env` / NAS GUI 用コピペ値の作成まで自動で完了します（macOS / Windows / Linux すべて同じコマンドです）。

```bash
cd deploy/relay-worker
node setup.mjs
```

::: tip 初回実行時だけ画面で入力する項目
- Cloudflare 未ログイン時はブラウザが開くので **「Allow」** をクリックします。
- 初回デプロイ時に `What would you like your workers.dev subdomain to be?` と聞かれたら、`y/n` ではなく **推測されにくい任意の英数字サブドメイン名** を入力して Enter を押してください（`*.workers.dev` と SSL 証明書は無料・独自ドメイン不要）。
- 完了後に表示される **ブラウザ用 URL** と **環境変数 4 項目** を控えて Step 2 へ進んでください。
:::

### 方法 B: 手動で 1 つずつ実行する場合

スクリプトを使わず手動で実行したい場合は、以下の 3 ステップを順に実行してください。

#### 1-2. 共有シークレット（`WEBRTC_RELAY_TOKEN`）を生成する

Worker 側と Tesroid 側の両方に設定する 64 文字のランダムトークンを作成し、メモ帳へ控えます。

::: code-group

```bash [macOS / Linux]
openssl rand -hex 32
```

```powershell [Windows (PowerShell)]
$bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
```

:::

#### 1-3. Worker のログイン・デプロイ・シークレット登録

`deploy/relay-worker` フォルダで順に実行します。

```bash
npx wrangler login
npx wrangler deploy
npx wrangler secret put WEBRTC_RELAY_TOKEN
```

::: warning 初回 `wrangler deploy` のポイント
- `What would you like your workers.dev subdomain to be?` と聞かれたら、`y/n` ではなく **推測されにくい任意の英数字サブドメイン名** を入力します（`*.workers.dev` と SSL 証明書は無料・独自ドメイン不要）。
- `cf` CLI の案内が出ても `npx wrangler` のままで問題ありません。
- `npx wrangler secret put WEBRTC_RELAY_TOKEN` は **初回 `deploy` の後** に実行し、1-2 で生成したトークンを貼り付けて Enter を押します。
:::

#### 1-4. 控えておく 2 つの URL

デプロイ完了時に表示された `https://<worker>.<subdomain>.workers.dev` から、次を控えます。

| 用途 | 値 |
| :--- | :--- |
| **ブラウザで開く URL（テスラ / スマホ / PC）** | `https://<worker>.<subdomain>.workers.dev` |
| **サーバー設定 `WEBRTC_SIGNALING_URL`** | `wss://<worker>.<subdomain>.workers.dev/_relay/connect` |

---

## Step 2: 実行環境を選んで Tesroid を起動する

お使いのサーバー環境（**Linux / NAS / Windows**）のタブを選んで進めてください。

<EnvTabs>
<template #linux>

### Linux（Ubuntu / Debian / ミニ PC）

1. GPU 権限を確認します（Intel / AMD GPU の場合。NVIDIA GPU の場合は NVIDIA Container Toolkit を事前導入）。
   ```bash
   ls -la /dev/dri
   sudo usermod -aG render,video,docker "$USER"
   # 権限反映のため一度ログアウト＆再ログイン
   ```
2. 展開した Tesroid フォルダ（`docker-compose.yml` がある場所）に `.env` を作成します。
   - Intel / AMD GPU: `COMPOSE_PROFILES=vaapi`
   - NVIDIA GPU: `COMPOSE_PROFILES=nvidia`
   - GPU なし: `COMPOSE_PROFILES=cpu`

   ```bash
   cat <<'EOF' > .env
   COMPOSE_PROFILES=vaapi
   TESROID_PORT=9001
   ENCODER_MODE=auto
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Step 1 で控えた 64 文字トークン>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   EOF
   chmod 600 .env
   ```
3. コンテナを起動し、ヘルスチェックを確認します（初回のみ Chrome 自動取得に 1〜2 分かかります）。
   ```bash
   docker compose up -d
   curl -s http://127.0.0.1:9001/api/health
   ```

</template>
<template #nas>

### NAS（TrueNAS SCALE / UGREEN / QNAP / Synology）

NAS の Docker GUI（Custom App / Compose / Container Station / Portainer）で新規プロジェクトを作成し、以下を設定します。機種ごとの細かい画面手順は [NAS 別ガイド](/nas/) も参照してください。

1. 以下の最小 Compose YAML を貼り付け、`<worker>...` とトークンを Step 1 の値へ差し替えます（Intel iGPU 非搭載 NAS の場合は `devices:` 行を削除）。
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
         WEBRTC_RELAY_TOKEN: "<Step 1 で控えた 64 文字トークン>"
         WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.l.google.com:19302"}]'
       volumes:
         - tesroid-data:/data
   volumes:
     tesroid-data:
   ```
   ::: tip GUI の Key / Value フォームで環境変数を個別入力する場合
   `WEBRTC_ICE_SERVERS` の Value 欄には外側の `'...'` を付けず、そのまま `[{"urls":"stun:stun.l.google.com:19302"}]` と入力してください。メモリに余裕がある NAS（8 GB 以上）では `shm_size: "2g"` に増やしても問題ありません。
   :::
2. プロジェクトを起動し、ログにリレー接続完了が出ていることを確認します。

</template>
<template #windows>

### Windows 10 / 11（Docker Desktop for Windows）

::: info Windows での注意点
Windows PC はスリープや Windows Update で切断されやすいため、24 時間常時運用には Linux / NAS を推奨します。
:::

1. Docker Desktop の **Settings ➔ General ➔ `Use the WSL 2 based engine`** が有効であることを PowerShell で確認します。
   ```powershell
   docker info --format "{{.OSType}} / {{.KernelVersion}}"
   ```
   NVIDIA GPU を使う場合は最新の Windows 用 NVIDIA ドライバを導入し、`docker run --rm --gpus all ubuntu:24.04 nvidia-smi` が通ることを確認します（NVIDIA 以外は `COMPOSE_PROFILES=cpu`）。
2. 展開した Tesroid フォルダで BOM なし UTF-8 の `.env` を作成します（`<worker>...` とトークンを差し替え）。
   ```powershell
   $envText = @"
   COMPOSE_PROFILES=cpu
   TESROID_PORT=9001
   ENCODER_MODE=auto
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Step 1 で控えた 64 文字トークン>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   "@ -replace "`r`n", "`n"
   [System.IO.File]::WriteAllText((Join-Path (Get-Location) ".env"), ($envText.TrimEnd() + "`n"), (New-Object System.Text.UTF8Encoding($false)))
   ```
3. コンテナを起動し、ヘルスチェックを確認します。
   ```powershell
   docker compose up -d
   curl.exe -s http://127.0.0.1:9001/api/health
   ```

</template>
</EnvTabs>

---

## Step 3: 初回 PIN 設定とデバイス認証 ON

1. 手元の PC またはスマホのブラウザで `https://<worker>.<subdomain>.workers.dev` を開きます。
2. オンボードガイドが表示されたら、**半角数字 4〜8 桁の PIN**・タイムゾーン・負荷プロファイル（MCU3 向け標準 / MCU2 向け軽量）を設定します。
3. **デバイス認証を ON にする（強く推奨）**:
   - PIN 画面右上メニュー（またはログイン後の HUD 右端歯車アイコン）➔ **「一般・配信」** タブから **「デバイス認証」** を有効化し、表示された招待 QR を管理用スマホの標準ブラウザで読み取ります。
   - 登録後に表示される `/pair/admin/` をスマホの標準ブラウザでブックマーク保存してください。
   - 詳細は [デバイス認証ガイド](/usage/device-auth) を参照してください。

---

## Step 4: テスラ車載ブラウザで接続・品質統計を確認

1. テスラ車載ブラウザで `https://<worker>.<subdomain>.workers.dev` を開きます。
2. デバイス認証 ON 時は画面に 6 桁コードが表示されるので、管理用スマホ（`/pair/admin/`）で承認して接続します。
3. 映像が映ったら、HUD 右端の歯車アイコン ➔ **「品質統計」** タブで接続状況が **`WebRTCリレー (P2P)`** になっていれば導入完了です（完全無料・TURN 消費ゼロ）。

::: warning プレミアムコネクティビティ回線で「接続中」から進まない場合
車載キャリア回線と自宅回線の NAT 相性（Symmetric NAT 等）で P2P 穴あけができない場合は、[方式 4: TURN リレー追加](/network/turn-relay) に沿って Cloudflare Realtime TURN（月 1,000 GB 無料）または自前 `coturn` を追加してください。
:::

## アップデート方法

```bash
docker compose pull
docker compose up -d --remove-orphans
```
