---
title: 品質統計・トラブルシューティング
description: 設定モーダル「品質統計」タブの見方（P2P / TURN 判別・エンコーダ・CPU）と、503 / 401 / 黒画面 / PIN ロックアウト等の症状別対処法です。
---

# 品質統計・トラブルシューティング

## 品質統計タブの見方（接続経路・エンコーダ・CPU）

HUD 右端の歯車アイコン ➔ **「品質統計」** タブを開くと、現在の接続経路（ブラウザの `RTCPeerConnection.getStats()` によるゼロ負荷判別）・稼働エンコーダ・サーバー CPU 使用率を確認できます。

| 接続状況の表示 | 意味 | TURN 無料枠の消費 |
| :--- | :--- | :---: |
| **`WebRTCリレー (P2P)`** | 入口は Worker、映像・音声は自宅と **P2P 直結**（主に PC / スマホ等で成立） | **消費なし（0 GB）** |
| **`WebRTCリレー (TURN)`** | 入口は Worker、映像・音声は **TURN 中継**（テスラ車載ブラウザの標準経路） | **消費あり** |
| **`WebRTC直結 (P2P)`** | 自宅直結＋映像は P2P 直結 | **消費なし** |
| **`WebRTC直結 (TURN)`** | 自宅直結＋映像は TURN 経由 | **消費あり** |
| **`WebSocket直結`** | 従来の WebSocket 接続 | 対象外 |

## よくあるエラーと対処法

### Cloudflare Workers リレー / WebRTC 関連

| 症状・エラー | 主な原因 | 対処法 |
| :--- | :--- | :--- |
| **`503` (`WEBRTC_RELAY_TOKEN is not configured`)** | Worker 側にシークレットが未登録 | 手元の PC で `npx wrangler secret put WEBRTC_RELAY_TOKEN` を実行する |
| **`503` (`HOME_OFFLINE`)** | 自宅 Tesroid が停止中、または外向き WSS が未接続 | コンテナログを確認し、`TRANSPORT_MODE=webrtc`（または `both`）、`WEBRTC_SIGNALING_URL`（`wss://.../_relay/connect`）、`WEBRTC_RELAY_TOKEN` の一致を確認 |
| **`401 DEVICE_UNAPPROVED`** | デバイス認証 ON で端末が未承認 | 管理用スマホ（`/pair/admin/`）で 6 桁コードを承認。スマホ紛失時は [デバイス認証の緊急復旧](/usage/device-auth#管理用スマホを紛失機種変更した場合の緊急復旧) を実施 |
| **PIN 入力後に「接続中」から進まない / 15 秒で切れる** | ① **TURN 未設定またはデバイス認証 OFF**（テスラ車載は回線を問わず TURN 必須）<br>② `WEBRTC_ICE_SERVERS` の JSON 構文誤り | ① [方式 4（TURN リレー詳細）](/network/turn-relay) に沿って TURN を設定し、設定 ➔ 一般・配信 で **デバイス認証を ON** にする<br>② NAS GUI で JSON の外側に余計なクォートがないか確認 |
| **TURN を設定したのに `WebRTCリレー (TURN)` にならない** | ① デバイス認証が OFF のまま<br>② `WEBRTC_TURN_API_URL` / トークン誤り | ① 設定 ➔ 一般・配信 で **デバイス認証を ON** にして承認済み端末で接続（OFF 時は安全ガードで TURN API を呼ばない）<br>② URL の `<TURN_KEY_ID>` とトークンに空白・改行がないか確認し、URL 末尾に `?ice=relay` を付けてテスト |

### エンコーダ・起動・認証関連

| 症状 | 原因・対処法 |
| :--- | :--- |
| **PIN を 10 回連続で間違えてサーバーが止まった** | ブルートフォース対策の自動緊急停止（`exit 1`）です。再起動だけでは起動ガードにより再停止するため、永続ボリューム／ホストフォルダ内の `/data/lockout.json` を削除してから `docker compose up -d`（または NAS GUI から起動）してください。設定や Chrome のログイン状態は保持されます。 |
| **ハードウェアエンコード（VAAPI / NVENC）が効かず CPU が高い** | `curl -s http://127.0.0.1:9001/api/health` の `encoder.backend` を確認してください。`software` の場合は `/dev/dri` の権限（Linux: `render` / `video` グループ）や NVIDIA Container Toolkit 設定を見直します。 |
| **NVIDIA 環境（eGPU 等）で黒画面になる** | `COMPOSE_PROFILES=cpu`（または `ENCODER_MODE=software`）へ切り替えて `libx264` で動作するか切り分けてください。 |
| **V0.X 系から V2 へ更新したら初期化画面が出た** | V2 では設定・プロファイル構造が刷新されています。画面の指示に従い旧 PIN で承認すると非互換データを安全に初期化して再起動し、オンボードガイドから再設定できます。 |
| **起動直後の `/api/health` が応答しない** | 初回起動時はコンテナ内で Google Chrome を自動取得するため 1〜2 分かかります。`docker logs -f tesroid` で進捗を確認してください。 |
