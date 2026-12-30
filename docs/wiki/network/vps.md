---
title: "応用: VPS 中継 / VPS 直接ホスト"
description: 自宅ポート開放なし・NAT 相性なし・定額課金で TCP 443 から 100% 安定接続できる VPS リバースプロキシ中継と VPS 直接ホストの構成です。
---

# 応用: VPS 中継 / VPS 直接ホスト

「CGNAT 回線で自宅のポート開放ができない」「WebRTC の NAT 相性や TURN の従量課金を一切気にせず、TCP 443 で 100% 確実に繋ぎたい」という方向けの定額構成です。

## 構成 1: 自宅サーバー ＋ VPS リバースプロキシ中継（おすすめ）

自宅の NAS / PC（VAAPI / NVENC 等のハードウェアエンコード活用）から、安価な定額 VPS（メモリ 512 MB〜1 GB 程度で十分）へ **外向きトンネル（WireGuard または SSH リモートポートフォワード）** を張り、VPS 側の Caddy / Nginx で HTTPS 終端する構成です。

- **メリット**: 自宅ポート開放不要・自宅 IP 非公開・自宅 GPU の高画質配信をそのまま活用可能・定額 VPS なら帯域従量リスクなし。
- **Tesroid 側設定**: `TRANSPORT_MODE=ws`、`TRUST_PROXY=true`（VPS からの転送 IP を信頼。**ポート `9001` は外部・非信頼ネットワークへ直接公開せず、SSH トンネル / WireGuard 経由のみ許可してください**）。
- **SSH トンネル例（自宅サーバー側）**:
  ```bash
  ssh -N -R 127.0.0.1:9001:127.0.0.1:9001 <VPS_USER>@<VPS_HOST>
  ```
  ※ 常時接続には `autossh` または WireGuard（systemd サービス化）を推奨します。
- **VPS 側 Caddy 例**:
  ```text
  <your-subdomain>.your-domain.com {
      reverse_proxy 127.0.0.1:9001 {
          flush_interval -1
      }
  }
  ```

## 構成 2: VPS 直接ホスト（自宅サーバーなし）

自宅に常時稼働サーバーを置かず、VPS 上で直接 Tesroid コンテナ（`COMPOSE_PROFILES=cpu`）と Caddy / Nginx を動かす構成です。

- **推奨スペック**: `x86_64` / 2〜4 vCPU / メモリ 2〜4 GB 以上（ソフトウェアエンコード `libx264` で 720p 30fps 実用動作）。
- **注意点**: 一部の動画配信サービスはデータセンター IP（VPS の IP）からの視聴を制限する場合があります。自宅回線 IP で視聴したい場合は **構成 1（VPS 中継）** または **[方式 3（Cloudflare Workers + WebRTC）](/network/cloudflare-webrtc)** を選択してください。
