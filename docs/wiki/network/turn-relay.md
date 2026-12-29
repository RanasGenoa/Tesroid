---
title: "方式 4: TURN リレー詳細（車載必須・自前 coturn）"
description: テスラ車載ブラウザの WebRTC 接続で必須となる TURN リレー（Cloudflare Realtime TURN 時限自動発行 / 自前 coturn 定額運用）の設定手順です。
---

# 方式 4: TURN リレー詳細（車載必須・自前 coturn）

実車検証の結果、テスラ車載ブラウザは **固定回線 Wi-Fi・スマホテザリング・プレミアムコネクティビティのいずれでも車載 OS 側のネットワーク制約により P2P 直結が通らないケースがあり、WebRTC 接続時は TURN リレーが必須** であることが確認されています。

このページでは、[方式 3（WebRTC + Cloudflare Workers + TURN）](/network/cloudflare-webrtc) や [方式 2（WebRTC + 自宅ポート開放）](/network/selfhost-webrtc) で使用する **TURN サーバー（Cloudflare Realtime TURN または自前 `coturn`）の設定詳細** を解説します。

## 選択肢 A: Cloudflare Realtime (Calls) TURN（最も簡単・月 1,000 GB 無料）

Tesroid v2.4 は Cloudflare Realtime TURN の **時限クレデンシャル自動発行 API** にネイティブ対応しています。

### 料金と安全ガード（必読）

| 項目 | 内容 |
| :--- | :--- |
| **無料枠** | **月 1,000 GB まで無料**（SFU と合算・送信側のみ計上） |
| **超過時料金** | 超過分 **$0.05 / GB**。**クレジットカード登録が必須** かつ **自動停止（Spend limits）非対応** |
| **Tesroid 側の安全ガード** | **デバイス認証（`deviceGate`）が ON かつ承認済み端末からのリクエスト時のみ** TURN API を呼び出します。デバイス認証 OFF のままでは TURN API は一切呼ばれません。 |

::: danger 従量課金リスクを構造的にゼロにしたい場合
Cloudflare Realtime TURN には上限で自動停止する機能がありません。従量課金の可能性を構造的にゼロにしたい場合は、以下のいずれかを選択してください：
- 下記の **選択肢 B（定額 VPS に自前 `coturn` を構築）**
- **[応用: VPS リバースプロキシ中継](/network/vps)**（TCP 443 の定額構成）
:::

### 手順 1: Cloudflare ダッシュボードで TURN Key を作成する {#create-turn-key}

1. [Cloudflare ダッシュボード](https://dash.cloudflare.com/) の左メニューから **「Realtime」**（または **「Calls」**）➔ **「TURN Keys」** を開きます（初回のみ支払い方法の登録が必要です）。
2. **「Create TURN Key」** をクリックし、任意の名前（例: `tesroid-turn`）で作成します。
3. 作成直後に表示される以下の 2 つをメモへ控えます。
   - **TURN Key ID**（`<TURN_KEY_ID>`）
   - **API Token**（`<TURN_API_TOKEN>`）※ **作成時の 1 回しか表示されません**。

### 手順 2: Tesroid の環境変数へ 3 変数を追加して起動／再起動する

既存の環境変数に加えて、以下 3 つを追加してコンテナを起動（または再起動）します。

```dotenv
WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
WEBRTC_TURN_API_TOKEN=<控えた API Token>
WEBRTC_TURN_TTL_SECONDS=3600
```

- 静的 `WEBRTC_ICE_SERVERS` に公開 STUN（`[{"urls":"stun:stun.l.google.com:19302"}]`）を残しておくと、PC / スマホ等 P2P 直結できる環境では TURN 枠（1,000 GB/月）を消費せず直接通信します。
- 資格情報は接続時にオンデマンド取得＋メモリキャッシュ（TTL の半分まで）されるため、手動更新は不要です。

### 手順 3: デバイス認証を ON にする（必須・課金安全ガード）

起動後、まだ有効にしていない場合は [デバイス認証ガイド](/usage/device-auth) に従って **デバイス認証を ON** にし、管理用スマホと車載ブラウザを承認済みにしておきます（OFF のままでは安全ガードにより TURN API は一切呼ばれません）。

### 手順 4: 自宅にいながら 100% TURN 経由を事前テストする（`?ice=relay`）

自宅 Wi-Fi や PC からでも、Worker の公開 URL の末尾にクエリ **`?ice=relay`** を付けて開くことで、P2P を強制禁止して **TURN リレー経路が正常に動くか** を検証できます。

- 例: `<Worker の公開 URL>` の末尾に `/?ice=relay` を付けてブラウザで開く

映像が表示されたら、HUD 右端の歯車アイコン ➔ **「品質統計」** タブを開き、接続状況が **`WebRTCリレー (TURN)`** になっていれば成功です。

::: tip 通常視聴時は `?ice=relay` を外してください
`?ice=relay` は検証専用の一時クエリです（設定は保存されません）。普段の視聴時はクエリなしの通常 URL で開いてください。
:::

---

## 選択肢 B: 自前 `coturn` を VPS 等に構築する場合（定額運用） {#coturn-setup}

従量課金のない定額 VPS 等に `coturn`（UDP/TCP 3478、TLS 5349 等）を構築した場合は、静的な `WEBRTC_ICE_SERVERS` に STUN と TURN を併記して設定します。

```dotenv
WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turns:<TURN_DOMAIN>:5349?transport=tcp","username":"<USER>","credential":"<PASS>"}]
```

自前 `coturn` を使う場合も、認証情報の漏洩防止のため **デバイス認証 ON** を強く推奨します。
