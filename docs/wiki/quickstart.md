---
title: クイックスタート（推奨ルート）
description: Linux・NAS・Windows の 3 環境別に、ポート開放不要の「方式 3（WebRTC + Cloudflare Workers + Cloudflare Realtime TURN）」で Tesroid を導入する最短手順です。
---

# クイックスタート（ここだけ見れば OK）

このページでは、**自宅ルーターのポート開放不要・自宅グローバル IP 非公開** で確実にテスラ車載ブラウザへ接続できる **方式 3（WebRTC + Cloudflare Workers + Cloudflare Realtime TURN）** の手順を 1 本道で案内します。

::: warning テスラ車載ブラウザでは TURN リレーが必須です
実車検証の結果、テスラ車載ブラウザは **固定回線 Wi-Fi・スマホテザリング・プレミアムコネクティビティのいずれでも車載 OS 側のネットワーク制約により P2P 直結できないケースがある（実質 TURN リレー必須）** ことが確認されています。
そのため本ガイドでは、最初から **Cloudflare Realtime TURN（月 1,000 GB 無料・クレカ登録必要・自動停止非対応）** と **デバイス認証 ON（必須）** を標準構成として案内します。
:::

::: tip クレカ登録・従量課金リスクを避けたい場合
自宅ポート開放（方式 1: WebSocket）、定額 VPS の自前 `coturn`、VPS 中継など他の選択肢は [4 つのネットワーク方式の選び方](/network/) を参照してください。
:::

## 全体構成と前提条件

- **サーバー側（`x86_64` のみ）**: Linux / NAS（Docker 対応）/ Windows 10・11（Docker Desktop + WSL2）。メモリ 2 GB 以上推奨。
- **手元の PC（初回 Worker デプロイ用）**: Windows / macOS / Linux のいずれかで **Node.js 22 LTS 以上**（最低 18+）が動く環境。`git` は不要です。
- **Cloudflare アカウント**: [dash.cloudflare.com](https://dash.cloudflare.com/) で作成（Cloudflare Realtime TURN を使う場合は **支払い方法の登録が必要**。月 1,000 GB 無料、超過分 $0.05/GB、自動停止非対応）。

```text
[Step 1-A] Cloudflare ダッシュボードで TURN Key を作成（Key ID と API Token を取得）
    │
    ▼
[Step 1-B] 手元の PC で Cloudflare Worker をデプロイ（setup.mjs で 7 環境変数を一括生成）
    │
    ▼
[Step 2] サーバー環境（Linux / NAS / Windows）で Tesroid を起動（7 環境変数）
    │
    ▼
[Step 3] Worker の HTTPS URL を開いて初期 PIN ＆ デバイス認証 ON（必須）
    │
    ▼
[Step 4] テスラ車載ブラウザで接続（品質統計で WebRTCリレー (TURN) を確認）
```

---

## Step 1-A: Cloudflare Realtime TURN Key を作成する（テスラ接続に必須）

最初に Cloudflare ダッシュボードで TURN Key を作っておくと、次の Step 1-B の自動セットアップスクリプト（`node setup.mjs`）で **7 つの環境変数をすべて一括生成** できます。

1. [Cloudflare ダッシュボード](https://dash.cloudflare.com/) の左メニューから **「Realtime」**（または **「Calls」**）➔ **「TURN Keys」** を開きます（初回のみ支払い方法の登録が必要です）。
2. **「Create TURN Key」** をクリックし、任意の名前（例: `tesroid-turn`）で作成します。
3. 作成直後に表示される以下の 2 つをメモへ控えます。
   - **TURN Key ID**（`<TURN_KEY_ID>`）
   - **API Token**（`<TURN_API_TOKEN>`）※ **作成時の 1 回しか表示されません**。

::: danger 従量課金と安全ガードについて
Cloudflare Realtime TURN は **月 1,000 GB 無料・超過分 $0.05/GB・自動停止（Spend limits）非対応** です。
Tesroid は悪用による課金を防ぐため、**デバイス認証（`deviceGate`）が ON かつ承認済み端末からの接続時のみ** TURN API を呼び出します（Step 3 で必ず ON にしてください）。
従量リスクを構造的にゼロにしたい場合は [方式 4 の自前 `coturn`](/network/turn-relay#coturn-setup) または [方式 1（WebSocket + 自宅ポート開放）](/network/selfhost-ws) / [VPS 中継](/network/vps) をご検討ください。
:::

---

## Step 1-B: Cloudflare Worker をデプロイする（全環境共通・手元の PC で実施）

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

`deploy/relay-worker` フォルダ内で **OS 共通の 1 コマンド** を実行すると、Cloudflare ログイン確認・Worker デプロイ・64 文字トークン生成・シークレット登録・Step 1-A の TURN Key 組み込み・`.env` / NAS GUI 用 **7 変数** コピペ値の作成まで自動で完了します（macOS / Windows / Linux すべて同じコマンドです）。

```bash
node setup.mjs
```

::: tip 初回実行時だけ画面で入力する項目
- Cloudflare 未ログイン時はブラウザが開くので **「Allow」** をクリックします。
- 初回デプロイ時に `What would you like your workers.dev subdomain to be?` と聞かれたら、`y/n` ではなく **推測されにくい任意の英数字サブドメイン名** を入力して Enter を押してください（`*.workers.dev` と SSL 証明書は無料・独自ドメイン不要）。
- 最後のプロンプトで Step 1-A の **TURN Key ID** と **API Token** を入力すると、完了後に **ブラウザ用 URL** と **環境変数 7 項目** がすべて表示されます。控えて Step 2 へ進んでください。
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

::: info 既存の Tesroid 環境（v2.x / VPS 等）から切り替える場合
- **イメージと `docker-compose.yml` の両方を v3.0 最新版へ更新してください**（`git pull` または最新 `docker-compose.yml` の再取得＋`docker compose pull`）。v2.x 時代の古い `docker-compose.yml` には `TRANSPORT_MODE` / `WEBRTC_*` の転送定義がないため、`.env` に追記してもコンテナへ渡らず `HOME_OFFLINE` になります。
- すでに `.env` がある場合は上書きせず、Step 1-B の 7 変数を追記して `docker compose up -d` でコンテナを再作成してください（`restart` では環境変数が反映されません）。
- 既存の LAN / VPS（nginx）経由の WebSocket 接続も併用したい場合は `TRANSPORT_MODE=both` を指定します。
:::

<EnvTabs>
<template #linux>

### Linux（Ubuntu / Debian / ミニ PC）

1. GPU 権限を確認します（Intel / AMD GPU の場合。NVIDIA GPU の場合は NVIDIA Container Toolkit を事前導入）。
   ```bash
   ls -la /dev/dri
   sudo usermod -aG render,video,docker "$USER"
   # 権限反映のため一度ログアウト＆再ログイン
   ```
2. Step 1-B で `deploy/relay-worker` に移動している場合は、リポジトリルート（`docker-compose.yml` がある場所）へ戻ってから `.env` を作成します（方法 A の `setup.mjs` で出力された 7 行をそのまま貼り付けられます）。
   - Intel / AMD GPU: `COMPOSE_PROFILES=vaapi`
   - NVIDIA GPU: `COMPOSE_PROFILES=nvidia`
   - GPU なし: `COMPOSE_PROFILES=cpu`

   ```bash
   # Step 1-B から続けて実行する場合（deploy/relay-worker からルートへ戻る）
   cd ../..
   cat <<'EOF' > .env
   COMPOSE_PROFILES=vaapi
   TESROID_PORT=9001
   ENCODER_MODE=auto
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Step 1-B で控えた 64 文字トークン>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
   WEBRTC_TURN_API_TOKEN=<Step 1-A で控えた API Token>
   WEBRTC_TURN_TTL_SECONDS=3600
   EOF
   chmod 600 .env
   ```
3. コンテナを起動し、ヘルスチェックと Worker リレー接続ログ（`webrtc_relay_lifecycle` で `phase: "connected"`）を確認します（初回のみ Chrome 自動取得に 1〜2 分かかります）。
   ```bash
   docker compose up -d
   curl -s http://127.0.0.1:9001/api/health
   docker logs tesroid 2>&1 | grep webrtc_relay | tail -n 5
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
         WEBRTC_RELAY_TOKEN: "<Step 1-B で控えた 64 文字トークン>"
         WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.l.google.com:19302"}]'
         WEBRTC_TURN_API_URL: "https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers"
         WEBRTC_TURN_API_TOKEN: "<Step 1-A で控えた API Token>"
         WEBRTC_TURN_TTL_SECONDS: "3600"
       volumes:
         - tesroid-data:/data
   volumes:
     tesroid-data:
   ```
   ::: tip GUI の Key / Value フォームで環境変数を個別入力する場合
   `WEBRTC_ICE_SERVERS` の Value 欄には外側の `'...'` を付けず、そのまま `[{"urls":"stun:stun.l.google.com:19302"}]` と入力してください。メモリに余裕がある NAS（8 GB 以上）では `shm_size: "2g"` に増やしても問題ありません。
   :::
2. プロジェクトを起動し、コンテナログに `webrtc_relay_lifecycle`（`phase: "connected"`）が出ていることを確認します。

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
2. Step 1-B で `deploy/relay-worker` に移動している場合は、リポジトリルート（`docker-compose.yml` がある場所）へ戻ってから BOM なし UTF-8 の `.env` を作成します（方法 A の `setup.mjs` で出力された 7 行をそのまま貼り付けられます）。
   ```powershell
   # Step 1-B から続けて実行する場合（deploy/relay-worker からルートへ戻る）
   cd ../..
   $envText = @"
   COMPOSE_PROFILES=cpu
   TESROID_PORT=9001
   ENCODER_MODE=auto
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Step 1-B で控えた 64 文字トークン>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
   WEBRTC_TURN_API_TOKEN=<Step 1-A で控えた API Token>
   WEBRTC_TURN_TTL_SECONDS=3600
   "@ -replace "`r`n", "`n"
   [System.IO.File]::WriteAllText((Join-Path (Get-Location) ".env"), ($envText.TrimEnd() + "`n"), (New-Object System.Text.UTF8Encoding($false)))
   ```
3. コンテナを起動し、ヘルスチェックと Worker リレー接続ログ（`webrtc_relay_lifecycle` で `phase: "connected"`）を確認します。
   ```powershell
   docker compose up -d
   curl.exe -s http://127.0.0.1:9001/api/health
   docker logs tesroid 2>&1 | Select-String webrtc_relay | Select-Object -Last 5
   ```

</template>
</EnvTabs>

---

## Step 3: 初回 PIN 設定とデバイス認証 ON（必須）

1. 手元の PC またはスマホのブラウザで `https://<worker>.<subdomain>.workers.dev` を開きます。
2. オンボードガイドが表示されたら、**半角数字 4〜8 桁の PIN**・タイムゾーン・負荷プロファイル（MCU3 向け標準 / MCU2 向け軽量）を設定します。
3. **デバイス認証を ON にする（必須）**:
   - **安全ガード仕様により、デバイス認証が OFF のままでは TURN API が呼ばれず、テスラ車載ブラウザから接続できません。**
   - PIN 画面右上メニュー（またはログイン後の HUD 右端歯車アイコン）➔ **「一般・配信」** タブから **「デバイス認証」** を有効化し、表示された招待 QR を管理用スマホの標準ブラウザで読み取ります。
   - 登録後に表示される `/pair/admin/` をスマホの標準ブラウザでブックマーク保存してください。
   - 詳細は [デバイス認証ガイド](/usage/device-auth) を参照してください。

::: tip `HOME_OFFLINE`（`Home Tesroid is not connected`）と表示される場合
Worker 側は正常に動作していますが、Tesroid コンテナからの外向き接続が未確立です。v3.0 へのイメージ更新、`TRANSPORT_MODE=webrtc`（または `both`）、`WEBRTC_SIGNALING_URL` 末尾の `/_relay/connect`、`WEBRTC_RELAY_TOKEN` の一致を確認してください（詳細は [トラブルシューティング](/reference/troubleshooting)）。
:::

---

## Step 4: テスラ車載ブラウザで接続・品質統計を確認

1. テスラ車載ブラウザで `https://<worker>.<subdomain>.workers.dev` を開きます。
2. デバイス認証 ON 時は画面に 6 桁コードが表示されるので、管理用スマホ（`/pair/admin/`）で承認して接続します。
3. 映像が映ったら、HUD 右端の歯車アイコン ➔ **「品質統計」** タブを開きます。テスラ車載ブラウザでは **`WebRTCリレー (TURN)`** と表示されれば導入完了です（PC / スマホ等の環境では `WebRTCリレー (P2P)` になる場合もあります）。

::: warning `WebRTCリレー (TURN)` で繋がらない場合
① **デバイス認証が ON** かつ承認済み端末であること、② `WEBRTC_TURN_API_URL` の `<TURN_KEY_ID>` と `WEBRTC_TURN_API_TOKEN` に空白・改行がないことを確認してください。詳細や自前 `coturn` への切替は [方式 4: TURN リレー設定詳細](/network/turn-relay) を参照してください。
:::

## アップデート方法

```bash
git pull  # ZIP 導入の場合は最新の docker-compose.yml を再取得
docker compose pull
docker compose up -d --remove-orphans
```

::: warning v2.x から v3.0 へ更新する際の注意
v2.x 時代の古い `docker-compose.yml` には `TRANSPORT_MODE` や `WEBRTC_*` 環境変数の定義が含まれていないため、`docker compose pull` だけでは `.env` の WebRTC 設定がコンテナへ渡らず `HOME_OFFLINE` になります。必ず `docker-compose.yml` 自体も最新版へ更新してから `docker compose up -d` を実行してください。
:::
