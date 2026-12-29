---
title: "方式 3: WebRTC + Cloudflare Workers（推奨）"
description: 自宅ポート開放不要・自宅 IP 非公開・VPS 不要で始められる BYO Cloudflare Workers + WebRTC P2P リレーの仕組みと完全導入手順です。
---

# 方式 3: WebRTC + Cloudflare Workers（推奨）

自宅ルーターの **ポート開放なし**・**自宅グローバル IP 非公開**・**VPS 契約なし**・**Workers Free プラン無料枠** で安全に外部接続できる方式です（[クイックスタート](/quickstart) の標準構成）。

## 仕組みと安全性

- **Cloudflare Worker を通るのは認証とシグナリングのみ**: 画面の HTML/JS・PIN 認証・デバイス認証・WebRTC 開始の合図（数 KB の HTTPS 通信）だけを自前 Worker（Durable Objects）が中継します。
- **映像・音声は Worker を通らない**: 認証通過後の映像・音声・タッチ操作は **WebRTC DataChannel で自宅サーバーとテスラ車載ブラウザが直接（または TURN 経由で）通信** するため、Cloudflare CDN の動画配信規約に抵触しません。
- **Free プランに十分収まる設計**: Worker の Durable Object は **WebSocket Hibernation API** に対応しており、アイドル時の課金枠（GB-秒）消費を抑えて Free プラン（10 万リクエスト/日・13,000 GB-秒/日）内に余裕で収まります（上限超過時も自動停止・課金なし）。
- **完全 BYO 原則**: Tesroid 公式の共有リレーは提供していません。ご自身の Cloudflare アカウント上に専用 Worker を 1 つ作成します。

## 全体フロー（PC 作業とサーバー / NAS 作業の分離）

1. **手元の PC（Windows / macOS / Linux）**: Node.js で `deploy/relay-worker` を Cloudflare へデプロイし、URL と共有トークン（`WEBRTC_RELAY_TOKEN`）を控える。
2. **自宅サーバー / NAS**: 控えた 4 つの環境変数を設定して Tesroid を起動する。
3. **ブラウザ**: Worker の `https://...` URL を開いて初期 PIN 設定と **デバイス認証 ON** を完了する。

## 手順 1: 手元の PC で Worker をデプロイする

1. **[Cloudflare](https://dash.cloudflare.com/) の無料アカウント** と、手元の PC に **Node.js 22 LTS 以上（最低 18+）** を用意します（サーバー／NAS 側への Node.js 導入は不要です）。
   - **Windows**: [nodejs.org](https://nodejs.org/) から LTS 版インストーラー（`.msi`）を導入し、PowerShell を開き直します。
   - **macOS**: [nodejs.org](https://nodejs.org/) の LTS 版インストーラー（`.pkg`）または `brew install node` で導入します。
   - **Linux**: パッケージマネージャまたは [nodejs.org](https://nodejs.org/) の手順で Node.js 22 LTS を導入します。
   - 確認: ターミナルで `node -v` と `npx -v` が表示されれば準備完了です。
2. [GitHub リポジトリ](https://github.com/RanasGenoa/Tesroid) の `deploy/relay-worker` フォルダを取得します（`git` がない場合は「Code ➔ Download ZIP」で展開）。

### 方法 A: 自動セットアップスクリプト（おすすめ・OS 共通）

macOS / Windows / Linux すべて同じ 1 コマンドで、ログイン確認・Worker デプロイ・64 文字トークン生成・シークレット登録・`.env` / NAS GUI 用コピペ値の表示まで自動完了します。

```bash
cd deploy/relay-worker
node setup.mjs
```

::: tip 初回デプロイ時の入力
未ログイン時はブラウザで「Allow」を押し、初回のみ表示される `workers.dev` サブドメイン質問には `y/n` ではなく推測されにくい任意の英数字名を入力してください。
:::

### 方法 B: 手動で 1 つずつ実行する場合

1. ランダムな 64 文字の共有シークレット（`WEBRTC_RELAY_TOKEN`）を生成してメモへ控えます。

::: code-group

```bash [macOS / Linux]
openssl rand -hex 32
```

```powershell [Windows (PowerShell)]
$bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
```

:::

2. `deploy/relay-worker` フォルダでログイン・デプロイ・シークレット登録を順に実行します。

```bash
cd deploy/relay-worker
npx wrangler login
npx wrangler deploy
npx wrangler secret put WEBRTC_RELAY_TOKEN
```

::: warning 初回 `wrangler deploy` でつまずきやすい点
- **`workers.dev` サブドメイン登録**: 初回に `What would you like your workers.dev subdomain to be?` と聞かれます。`y/n` ではなく、推測されにくい任意の英数字サブドメイン名を入力して Enter を押してください（無料・独自ドメイン不要）。
- **`cf` CLI の案内**: 警告が出ても `npx wrangler` のままで問題ありません。
- **`secret put` の順番**: 必ず初回 `deploy` の完了後に実行してください（未登録の間は Worker が `503` fail-closed で安全に保護されます）。
:::

3. 完了 URL（`https://<worker>.<subdomain>.workers.dev`）から、サーバー設定用の WebSocket URL を控えます。
   - **ブラウザで開く URL**: `https://<worker>.<subdomain>.workers.dev`
   - **`WEBRTC_SIGNALING_URL`**: `wss://<worker>.<subdomain>.workers.dev/_relay/connect`（先頭を `wss://`、末尾に `/_relay/connect`）

## 手順 2: Tesroid サーバー / NAS 側の環境変数

以下の 4 変数を `.env` または NAS の Docker GUI 環境変数欄へ設定してコンテナを起動します。

```dotenv
TRANSPORT_MODE=webrtc
WEBRTC_SIGNALING_URL=wss://<worker>.<subdomain>.workers.dev/_relay/connect
WEBRTC_RELAY_TOKEN=<生成した 64 文字のトークン>
WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
```

::: tip LAN 内から WebSocket でも直結したい場合
`TRANSPORT_MODE=both` にすると、LAN 内からの通常アクセスは WebSocket、Worker 経由や `?transport=webrtc` 付きは WebRTC で動作します。外部リレー専用なら `TRANSPORT_MODE=webrtc` がシンプルです。
:::

::: tip NAS GUI での入力と `network_mode: host`
- Docker GUI の Key / Value 欄に `WEBRTC_ICE_SERVERS` を貼る場合は、外側の `'...'` を付けず `[{"urls":"stun:stun.l.google.com:19302"}]` と入力してください（Compose YAML に直書きするときだけシングルクォートで囲みます）。
- 仮想スイッチ等で NAT が二重になり P2P 成立率が低い NAS では、`network_mode: host` に切り替えると改善する場合があります（`ports:` を外し、`PORT` 環境変数がホストポートになります）。
:::

## 手順 3: 初回 PIN 設定とデバイス認証 ON

1. 手元の PC / スマホで `https://<worker>.<subdomain>.workers.dev` を開き、初期 PIN（4〜8 桁）を設定します（この時点では WebRTC 接続なしで完了できます）。
2. 設定・管理コンソール ➔ **「一般・配信」** タブから **デバイス認証を ON** にし、管理用スマホで招待 QR を登録します（詳細は [デバイス認証ガイド](/usage/device-auth)）。
3. テスラ車載ブラウザで同じ URL を開き、接続後に設定 ➔ **「品質統計」** タブで **`WebRTCリレー (P2P)`** と表示されれば完了です。

## P2P が繋がらない場合（次のステップ）

車載プレコネ回線と自宅回線の組み合わせ（Symmetric NAT 等）で「接続中」から進まない場合は、[方式 4: TURN リレー追加](/network/turn-relay) に進んで TURN サーバーを追加してください。
