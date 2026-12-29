# ポート開放ゼロ・Cloudflare Workers + WebRTC 完全導入ガイド（NAS / 初心者向け）

自宅ルーターの **ポート開放なし**・**自宅グローバル IP 非公開**・**VPS 契約なし** で、自宅の NAS（TrueNAS SCALE / UGREEN / QNAP / Synology 等）や PC 上の Tesroid へテスラ車載ブラウザから安全に接続するための手順書です。

> [!WARNING]
> **テスラ車載ブラウザでは TURN リレー設定が必須です**
> 実車検証の結果、テスラ車載ブラウザは **固定回線 Wi-Fi・スマホテザリング・プレミアムコネクティビティのいずれでも車載 OS 側のネットワーク制約により P2P 直結できないケースがある** ことが確認されています。
> そのため本ガイドでは、最初から **Cloudflare Workers（Free プラン）＋ Cloudflare Realtime (Calls) TURN（月 1,000 GB 無料・クレカ登録必要・自動停止非対応）＋ デバイス認証 ON（必須）** を標準構成として案内します（PC / スマホ等の P2P が通る端末は自動で P2P を利用します）。クレカ登録や従量超過リスクを構造的にゼロにしたい場合は、自前 `coturn`・方式 1（WebSocket + 自宅ポート開放）・VPS 中継を選択してください。

---

## 0. 全体像（手元の PC 作業と NAS 作業の分離）

NAS の管理画面（Docker GUI）だけでは Cloudflare へのデプロイ操作ができないため、**「① 手元の PC（Windows / macOS / Linux）で TURN Key と Cloudflare Worker を作って 7 つの値を控える」→「② 控えた 7 個の値を NAS の環境変数欄にコピペする」** という流れで進めます。

```text
┌──────────────────────────────────────────────────────────┐
│  ① 手元の PC（Windows / macOS / Linux）での作業（初回のみ）│
│   1. Node.js 準備 & deploy/relay-worker を取得            │
│   2. Cloudflare Realtime TURN Key を作成（車載接続に必須） │
│   3. setup.mjs（または手動 wrangler）で Worker をデプロイ │
└───────────────────────────┬──────────────────────────────┘
                            │ 控えた 7 個の値をコピペ
                            ▼
┌──────────────────────────────────────────────────────────┐
│  ② NAS（Docker GUI / .env）での作業                       │
│   ・TRANSPORT_MODE=webrtc                                │
│   ・WEBRTC_SIGNALING_URL=wss://.../_relay/connect        │
│   ・WEBRTC_RELAY_TOKEN=<生成したトークン>                 │
│   ・WEBRTC_ICE_SERVERS=[{"urls":"stun:..."}]             │
│   ・WEBRTC_TURN_API_URL / TOKEN / TTL（標準必須）         │
└───────────────────────────┬──────────────────────────────┘
                            │ コンテナ起動 → ブラウザで開く
                            ▼
┌──────────────────────────────────────────────────────────┐
│  ③ ブラウザでの初回セットアップ                           │
│   1. Worker の https://... で初期 PIN を設定              │
│   2. 設定 → 一般・配信 → デバイス認証を ON（必須）        │
│   3. 設定 → 品質統計タブで接続経路（TURN / P2P）を確認     │
└──────────────────────────────────────────────────────────┘
```

### なぜ Cloudflare の動画配信規約に引っかからないのか？
- Cloudflare Worker（Durable Objects）を通るのは、**画面の HTML/JS・PIN 認証・デバイス認証・WebRTC 接続開始の合図（数 KB の HTTPS 通信）だけ** です。
- 認証通過後の **映像・音声・タッチ操作は WebRTC DataChannel で自宅サーバーとテスラ車載ブラウザが直接（または TURN 経由で）通信** し、Worker を一切通過しません。
- さらに Worker の Durable Object は **WebSocket Hibernation API** に対応しているため、アイドル時の課金枠（GB-秒）消費を抑え、**Cloudflare Workers Free プラン（13,000 GB-秒/日）内に十分収まります**。

> [!NOTE]
> Tesroid 公式の共有リレー／共有 TURN サーバーは提供していません（完全 BYO: Bring Your Own Infrastructure 原則）。ご自身の Cloudflare アカウント上に専用リレーを作成して運用します。

---

## Step 1: 事前準備（手元の PC 側）

### 1-1. Cloudflare アカウントと Node.js の準備
1. [Cloudflare](https://dash.cloudflare.com/) のアカウントを作成しておきます（Cloudflare Realtime TURN を利用するため **支払い方法の登録が必要** です）。
2. 手元の PC（Windows / macOS / Linux）に **Node.js 22 LTS 以上**（最低 18+、`npx` が使える状態）をインストールします。
   - 公式サイト（[nodejs.org](https://nodejs.org/)）から LTS 版インストーラーを入れて、ターミナル（Windows は PowerShell、macOS はターミナル）で次を確認します：
     ```bash
     node -v
     npx -v
     ```

### 1-2. `deploy/relay-worker` フォルダの取得（`git` 不要でも OK）
- **`git` を使わない場合（初心者おすすめ）**:
  1. GitHub の Tesroid リポジトリ画面で右上 **「Code」➔「Download ZIP」** をクリックしてダウンロード・展開します。
  2. 展開したフォルダの中にある `deploy/relay-worker` フォルダ（`wrangler.toml` と `src/index.mjs` が入っています）を使います。
- **`git` を使う場合**:
  ```bash
  git clone https://github.com/RanasGenoa/Tesroid.git
  cd Tesroid/deploy/relay-worker
  ```

---

## Step 2（テスラ車載接続に必須）: Cloudflare Realtime (Calls) TURN Key の作成

テスラ車載ブラウザは **固定回線 Wi-Fi・テザリング・プレミアムコネクティビティを問わず** 車載 OS 側の制約により P2P 穴あけが失敗するケースが確認されています。そのため最初に **TURN Key** を作成しておきます（次の Step 3 の `node setup.mjs` でまとめて 7 変数を一括出力できます）。

### 2-1. 料金体系と安全ガード（必ず事前にお読みください）

| サービス | 無料枠 | 超過時の扱い・課金リスク | 安全策 |
| :--- | :--- | :--- | :--- |
| **Cloudflare Workers + Durable Objects**（Step 3 のリレー） | 10 万リクエスト/日・13,000 GB-秒/日（Hibernation API で余裕） | Free プラン上限で **自動停止・課金なし** | クレカ不要で安全 |
| **Cloudflare Realtime (Calls) TURN**（本ステップ） | **月 1,000 GB まで無料**（SFU と合算・送信側のみ計上） | 超過分 **$0.05/GB**。**クレジットカード登録が必須** かつ **自動停止（Spend limits）非対応** | **デバイス認証 ON が必須**（下記参照） |

> [!CAUTION]
> **TURN 併用時の重要セキュリティ仕様**:
> - Cloudflare Realtime TURN には上限で自動停止する機能がないため、第三者に TURN 資格情報を悪用されると従量課金が発生するリスクがあります。
> - そのため Tesroid は **デバイス認証（`deviceGate`）が ON かつ承認済み端末からのリクエスト時のみ** TURN API を呼び出して資格情報を返す安全設計になっています（デバイス認証が OFF のままだと、環境変数を設定しても TURN API は呼ばれず STUN のみにフォールバックします）。
> - **従量課金リスクを構造的にゼロにしたい場合**:
>   - 定額の安価な VPS で自前の `coturn` を立てる、または
>   - [VPS リバースプロキシ中継](NETWORK.md#vps-中継-自宅サーバー--vps-リバースプロキシ中継cgnat--二重ルーター対策) / 方式 1（WebSocket + 自宅ポート開放）を選択してください。

### 2-2. Cloudflare ダッシュボードでの TURN Key 作成手順
1. [Cloudflare ダッシュボード](https://dash.cloudflare.com/) にログインし、左メニューから **「Realtime」**（または **「Calls」**）➔ **「TURN Keys」** を開きます（初回は支払い方法の登録が求められます）。
2. **「Create TURN Key」**（または「Create」）をクリックし、任意の名前（例: `tesroid-turn`）を付けて作成します。
3. 作成直後に表示される以下の 2 つを必ずメモ帳へ控えてください：
   - **TURN Key ID**（`<TURN_KEY_ID>`）
   - **API Token**（`<TURN_API_TOKEN>`）※ **作成時の 1 回しか表示されません**。閉じてしまった場合は新しく Key を作り直してください。

---

## Step 3: Cloudflare Worker のデプロイ（手元の PC 側）

手元の PC のターミナル（Windows は PowerShell）で、`deploy/relay-worker` フォルダへ移動します。

```bash
cd deploy/relay-worker
```

### 方法 A: 自動セットアップスクリプトで一括実行する（おすすめ・macOS / Windows / Linux 共通）

ログイン確認・Worker デプロイ・64 文字の共有シークレット生成・シークレット登録・Step 2 の TURN Key 組み込み・NAS / `.env` 用 **7 変数** の表示までを 1 コマンドで自動化できます：

```bash
node setup.mjs
```

プロンプトで Step 2 の **TURN Key ID** と **API Token** を入力すると、Step 4 にそのまま貼り付けられる 7 変数（`.env` / NAS GUI / Compose YAML 形式）が表示されます。控えて **Step 4** へ進んでください。

### 方法 B: 手動で 1 つずつ実行する場合

#### 3-0. 共有シークレット（`WEBRTC_RELAY_TOKEN`）の生成
自宅 Tesroid と Cloudflare Worker の間を認証するランダムな秘密文字列（64 文字の 16 進数）を 1 つ作成し、メモ帳などへ控えておきます（**後で Worker 側と NAS 側の両方に同じ値を入れます**）。

- **macOS / Linux（ターミナル）**:
  ```bash
  openssl rand -hex 32
  ```
- **Windows（PowerShell）**:
  ```powershell
  $bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
  ```

#### 3-1. Cloudflare へログイン
```bash
npx wrangler login
```
- 初回実行時に `Need to install the following packages: wrangler... Ok to proceed? (y)` と聞かれたら **`y`** を押します。
- ブラウザが自動で開くので、Cloudflare の権限承認画面で **「Allow」** をクリックします。ターミナルに `Successfully logged in.` と出れば完了です。

#### 3-2. Worker の初回デプロイ
```bash
npx wrangler deploy
```

> [!IMPORTANT]
> **初回 `wrangler deploy` でよくあるつまずきポイント**
> 1. **`workers.dev` サブドメイン登録プロンプト**:
>    Cloudflare Workers を初めて使うアカウントでは、途中で `What would you like your workers.dev subdomain to be?` のような質問が出ます。ここは **`y/n` ではなく、使いたい任意の英数字サブドメイン名**（例: `my-home-relay-xxxx` のように推測されにくい名前）を入力して Enter を押してください。
>    - `*.workers.dev` のドメインと有効な公的 SSL 証明書（HTTPS）は **無料** で自動発行されるため、**独自ドメインの購入は不要** です。
> 2. **`cf` CLI 推奨の警告メッセージ**:
>    実行時に新しい CLI（`cf`）の利用を案内するメッセージが表示されることがありますが、**そのまま `npx wrangler` を使い続けて全く問題ありません**。
> 3. **デプロイ完了 URL を控える**:
>    完了すると `https://<worker名>.<サブドメイン>.workers.dev` のような URL が表示されます。これを控えておきます。

#### 3-3. 共有シークレット（`WEBRTC_RELAY_TOKEN`）の登録
**初回 `wrangler deploy` が終わってから**、次のコマンドで手順 3-0 で生成したトークンを Worker へ登録します：

```bash
npx wrangler secret put WEBRTC_RELAY_TOKEN
```

- `Enter a secret value:` と出たら、手順 3-0 で控えた 64 文字のトークンを貼り付けて Enter を押します（入力文字は画面に表示されませんが正常です）。
- ※ `deploy` 直後から `secret put` を終えるまでの間は、Worker が `503`（fail-closed）で全アクセスを安全に拒否する設計になっています。

#### 3-4. NAS 側へ転記する URL の変換メモ
デプロイで表示された URL を、次のルールで NAS 用の `WEBRTC_SIGNALING_URL` へ変換して控えておきます：

| 用途 | 形式の例 |
| :--- | :--- |
| **ブラウザ（テスラ / スマホ / PC）で開く URL** | `https://<your-worker>.<your-subdomain>.workers.dev` |
| **NAS の `WEBRTC_SIGNALING_URL` に入れる値** | `wss://<your-worker>.<your-subdomain>.workers.dev/_relay/connect` |

> [!WARNING]
> - 先頭を `https://` から **`wss://`** に変え、末尾に **`/_relay/connect`** を付けるのを忘れないでください。
> - `WEBRTC_RELAY_TOKEN` や `WEBRTC_TURN_API_TOKEN` は絶対に Git や `wrangler.toml` へ直書きしないでください。

---

## Step 4: NAS / 自宅サーバー側への環境変数設定と起動

ここから NAS / 自宅サーバー側の作業です。Tesroid コンテナの環境変数（Docker GUI の環境変数設定欄、または `.env`）へ、以下の **7 つ** を追加してコンテナを起動（または再作成）します。

### 4-1. 標準必須の 7 変数

```dotenv
TRANSPORT_MODE=webrtc
WEBRTC_SIGNALING_URL=wss://<your-worker>.<your-subdomain>.workers.dev/_relay/connect
WEBRTC_RELAY_TOKEN=<Step 3 で控えた 64 文字のトークン>
WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
WEBRTC_TURN_API_TOKEN=<Step 2 で控えた API Token>
WEBRTC_TURN_TTL_SECONDS=3600
```

- Tesroid は承認済み端末の接続時のみオンデマンドで時限 TURN 資格情報を自動取得・メモリキャッシュ（TTL の半分まで）するため、手動更新や常駐 cron は一切不要です。
- 静的 `WEBRTC_ICE_SERVERS` に公開 STUN も残しておくと、PC / スマホ等の P2P 直結できる環境では TURN の 1,000 GB/月 枠を消費せず直接通信します。

> [!TIP]
> **LAN 内（自宅内）から従来の WebSocket でも直結したい場合**:
> `TRANSPORT_MODE=both` にすると、自宅 LAN 内の通常アクセスは WebSocket、外部 Worker URL 経由や `?transport=webrtc` 付きアクセスは WebRTC で動作します。外部リレー専用で運用する場合は `TRANSPORT_MODE=webrtc` がシンプルでおすすめです。

### 4-2. NAS 別 Docker GUI での貼り付け・ネットワーク設定のコツ

- **TrueNAS SCALE / UGREEN / QNAP / Synology / Portainer 共通（JSON 値の入力注意）**:
  - GUI の「環境変数（Key / Value）」フォームに `WEBRTC_ICE_SERVERS` を入力する場合、Value 欄には **外側のクォート（`'...'` や `"..."`）を付けず**、そのまま `[{"urls":"stun:stun.l.google.com:19302"}]` と貼り付けてください。
  - Compose YAML の `environment:` に直接書く場合は、YAML 構文エラーを防ぐため `WEBRTC_ICE_SERVERS` を **シングルクォートで囲みます**：
    ```yaml
    environment:
      TRANSPORT_MODE: "webrtc"
      WEBRTC_SIGNALING_URL: "wss://<your-worker>.<your-subdomain>.workers.dev/_relay/connect"
      WEBRTC_RELAY_TOKEN: "<Step 3 で控えた 64 文字のトークン>"
      WEBRTC_ICE_SERVERS: '[{"urls":"stun:stun.l.google.com:19302"}]'
      WEBRTC_TURN_API_URL: "https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers"
      WEBRTC_TURN_API_TOKEN: "<Step 2 で控えた API Token>"
      WEBRTC_TURN_TTL_SECONDS: "3600"
    ```
- **`network_mode: host` と通常ブリッジ（`ports: 9001:8080`）の違い**:
  - **通常ブリッジ（既定）**: ほとんどの環境ではそのまま動作します（自宅サーバーから外向きの WSS・STUN/UDP・TURN へ接続するため、ルーター側のポート開放は不要です）。
  - **`network_mode: host`**: ブリッジ構成で NAT が二重になり PC / スマホ等の P2P 接続率が落ちる環境（一部 NAS の仮想スイッチ等）では、`network_mode: host` にするとホストのネットワークスタックを直接使うため STUN の P2P 成立率が改善する場合があります（`network_mode: host` 時は `ports:` 指定を外し、`PORT` 環境変数がそのままホストポートになります）。

### 4-3. 起動ログの確認
コンテナ起動後、ログにリレー接続成功が出ていることを確認します（TrueNAS / NAS のログ画面、または `docker logs -f tesroid`）。
- 自宅側から `WEBRTC_SIGNALING_URL` へ外向き WSS が張れると、外部の Worker URL が開けるようになります。
- ※ `WEBRTC_SIGNALING_URL` と `WEBRTC_RELAY_TOKEN` のどちらか片方が空のままだと、安全のため外向き接続は開始されません（fail-closed）。

---

## Step 5: ポート開放ゼロでの初回 PIN 設定・デバイス認証 ON（必須）・テスラ接続

ここが重要なポイントです。**初回 PIN 設定とデバイス認証の有効化は、WebRTC 映像が繋がる前（HTTPS 通信だけ）で完了できます**。

1. **手元の PC またはスマホ** のブラウザで、Step 3 で控えた Worker の URL（`https://<your-worker>.<your-subdomain>.workers.dev`）を開きます。
   - アドレスバーに鍵マーク（有効な HTTPS）が表示され、Tesroid の初回セットアップ画面（オンボードガイド）が開けばリレー疎通は成功です。
2. **初期 PIN（半角数字 4〜8 桁）と基本設定を完了** します。
3. **デバイス認証を ON にして管理用スマホを登録する（必須）**:
   - **安全ガード仕様により、デバイス認証が OFF のままでは TURN API が呼ばれず、テスラ車載ブラウザから接続できません。**
   - PIN ログイン画面の右上メニュー（またはログイン後の HUD 右端の歯車アイコン）➔ **「設定・管理コンソール」** ➔ **「一般・配信」** タブを開きます。
   - **「デバイス認証」** を有効化するウィザードを進めると、管理用スマホ登録用の **招待 QR コード** が表示されます。
   - ※ リレー経由でアクセスしている場合でも、Tesroid が `WEBRTC_SIGNALING_URL` から自動で Worker の公開 `https://` オリジンを導出して正しい招待 QR を生成します。
   - 管理用スマホの標準ブラウザで QR を読み取って登録し、**表示された `/pair/admin/` の URL を標準ブラウザのブックマークへ保存** してください（「ホーム画面に追加」は OS 仕様で Cookie が分離されるため非対応）。
4. **テスラ車載ブラウザで接続テスト**:
   - 車載ブラウザで `https://<your-worker>.<your-subdomain>.workers.dev` を開きます。
   - 車載画面に 6 桁の確認コードが表示されるので、管理用スマホ（`/pair/admin/`）で承認すれば TURN 経由で接続開始します（未承認の第三者には Answer SDP＝自宅 IP 候補も TURN 資格情報も一切返さず `401` で即時遮断されます）。

---

## Step 6: 接続確認（品質統計タブ）・`?ice=relay` テスト・トラブルシューティング

### 6-1. 「品質統計」タブで接続経路を確認する
映像が映ったら、上部 HUD 右端の歯車アイコン ➔ **「品質統計」** タブを開き、**「接続状況」** の表示を確認します（サーバーへの追加負荷ゼロでブラウザの `RTCPeerConnection.getStats()` から自動判別します）：

| 接続状況の表示 | 意味 | TURN 無料枠の消費 |
| :--- | :--- | :---: |
| **`WebRTCリレー (P2P)`** | 入口（認証・シグナリング）は Worker、映像・音声は自宅と **P2P 直結**（主に PC / スマホ等で成立） | **消費なし（0 GB）** |
| **`WebRTCリレー (TURN)`** | 入口は Worker、映像・音声は **TURN 中継**（テスラ車載ブラウザの標準経路） | **消費あり**（月 1,000 GB 枠） |
| **`WebRTC直結 (P2P)`** | Worker を通さず直接アクセス＋映像は P2P 直結（`TRANSPORT_MODE=both` 時の LAN/直結など） | **消費なし** |
| **`WebRTC直結 (TURN)`** | Worker を通さず直接アクセス＋映像は TURN 経由 | **消費あり** |
| **`WebSocket直結`** | 従来の WebSocket 接続 | 対象外 |

同タブでは稼働中の **エンコーダ種別・解像度** や **サーバー CPU 使用率** もあわせて確認できます。

### 6-2. 自宅にいながら Symmetric NAT（100% TURN 経由）を事前テストする
Step 2・Step 4 で TURN を設定した場合、自宅 Wi-Fi や PC からでも URL の末尾に **`?ice=relay`** を付けて開くことで、P2P を強制禁止して **100% TURN 経由で繋がるか** を事前検証できます：

```text
https://<your-worker>.<your-subdomain>.workers.dev/?ice=relay
```

- 正常に映像が映り、設定 ➔ **「品質統計」** タブの接続状況が **`WebRTCリレー (TURN)`** になっていれば、車載プレコネ回線等の厳しい NAT 環境でも TURN リレーが機能する準備が整っています。
- ※ `?ice=relay` は検証時のみ使用してください（設定はブラウザに保存されません）。通常視聴時はクエリなしの通常 URL で開いてください。

### 6-3. よくあるエラーと対処法

| 症状・エラー | 主な原因 | 対処法 |
| :--- | :--- | :--- |
| **`503` (`WEBRTC_RELAY_TOKEN is not configured`)** | Worker 側に `WEBRTC_RELAY_TOKEN` シークレットが未登録 | 手元の PC で `npx wrangler secret put WEBRTC_RELAY_TOKEN` を実行する（Step 3-3） |
| **`503` (`HOME_OFFLINE`)** | 自宅 Tesroid コンテナが停止中、または外向き WSS が張れていない | NAS の Tesroid ログを確認し、`TRANSPORT_MODE=webrtc`（または `both`）、`WEBRTC_SIGNALING_URL`（`wss://.../_relay/connect`）、`WEBRTC_RELAY_TOKEN` の一致を確認 |
| **`401 DEVICE_UNAPPROVED`** | デバイス認証が ON で、アクセスした端末が未承認 | 管理用スマホの `/pair/admin/` から車載画面に表示された 6 桁コードを承認する。管理スマホを紛失した場合は [docs/DEPLOYMENT.md](DEPLOYMENT.md#1-2-デバイス認証の運用前提管理用スマホ紛失時の緊急復旧) の `device-auth.json` 削除復旧を実施 |
| **PIN 入力後に「接続中」から進まない / 15 秒で切れる** | ① **TURN 未設定またはデバイス認証 OFF**（テスラ車載は回線を問わず TURN 必須）<br>② `WEBRTC_ICE_SERVERS` が空・JSON 構文エラー | ① Step 2・Step 4 の TURN を設定し、Step 5 で **デバイス認証を ON** にする<br>② NAS GUI で JSON の外側に余計なクォートが付いていないか確認（Step 4-2） |
| **TURN を設定したのに `WebRTCリレー (TURN)` にならない（`?ice=relay` で失敗）** | ① デバイス認証が OFF のまま<br>② `WEBRTC_TURN_API_URL` の `<TURN_KEY_ID>` やトークン誤り | ① 設定 ➔ 一般・配信 で **デバイス認証を ON** にして承認済み端末で接続する（OFF 時は安全のため TURN API が呼ばれない）<br>② URL が `https://` 始まりか、Key ID と API Token に余計な空白・改行がないか確認 |

---

## 関連ドキュメント

- **ビルド不要の全体スタートガイド**: [docs/QUICKSTART.md](QUICKSTART.md)
- **その他の公開パターン（Caddy / Nginx・VPS 中継・Cloudflare Tunnel 規約注意）**: [docs/NETWORK.md](NETWORK.md)
- **NAS GUI Compose YAML・管理スマホ紛失復旧・VAAPI 診断**: [docs/DEPLOYMENT.md](DEPLOYMENT.md)
- **Worker テンプレート本体・技術リファレンス**: [deploy/relay-worker/README.md](../deploy/relay-worker/README.md)
