# 外部公開 & ネットワーク設定詳細ガイド（高度な構成リファレンス）

本書は、Tesroid を自宅サーバー（オンプレミス）やクラウド VM（VPS）上に構築し、**テスラ車載ブラウザから安全かつ超低遅延でアクセスするためのネットワーク設計・各種リバースプロキシ構築マニュアル** です。

> [!TIP]
> **初めて導入される方へ（かんたんセットアップ）**:
> 公開済み Docker イメージを使った起動からテスラ車載ブラウザ向け HTTPS 公開までの全体手順は、**[かんたん導入ガイド (docs/QUICKSTART.md)](QUICKSTART.md)** をご覧ください。

---

## 1. テスラ車載ブラウザのネットワーク通信要件（必読）

テスラ車載ブラウザ（Chromium ベース）から Tesroid にアクセスして動画ストリーミング・タッチ操作を行うには、以下の **4つの技術要件** を満たす必要があります。

```text
[ Tesla 車載ブラウザ ]
        │
        │ 🔐 HTTPS / WSS (ポート 443 / 有効な公的SSL証明書)
        ▼
[ リバースプロキシ (Caddy / Nginx / VPS) ]  <-- Let's Encrypt / ZeroSSL 等 (SSL終端)
        │
        │ 🚀 HTTP / WS (ポート 9001 / バッファリングOFF / タイムアウト延長)
        ▼
[ Tesroid コンテナ (Port 8080) ]
```

1. **HTTPS (SSL/TLS) の完全適用 (必須)**:
   - テスラ車載ブラウザは **セキュアコンテキスト（HTTPS）でのみ WebCodecs API (`VideoDecoder`) を有効化** します。HTTP (非暗号化) ではストリーミング画面が初期化されず真っ暗になります。
2. **公的 CA による有効な SSL/TLS 証明書 (必須)**:
   - Let's Encrypt、ZeroSSL 等の公的機関が署名した有効な証明書が必要です。
   - **自己署名証明書（オレオレ証明書）は不可**: テスラ車載ブラウザでは警告を無視して進む操作がブロックされる、あるいは WebSocket 接続が即座に拒否されます。
3. **単一ポート / 単一ドメイン構成 (推奨)**:
   - Web 画面の読み込み（HTTPS:443）とストリーミング用 WebSocket（WSS:443）を同一ドメイン・ポート（443）で中継します。
4. **WebSocket タイムアウト防止 & バッファリング無効化 (超低遅延に必須)**:
   - リバースプロキシ側のバッファリング（`proxy_buffering`）を必ず **OFF** にします。バッファリングが有効な場合、H.264フレームがプロキシ内に滞留し、致命的な遅延やカクつきが発生します。
   - 接続タイムアウト（Read/Send Timeout）を長期間（24時間以上）に設定し、走行中の不意な切断を防止します。
5. **リバースプロキシ配下の認証 IP レート制限（`TRUST_PROXY` 設定）**:
   - リバースプロキシ経由では Tesroid から見える接続元が常にプロキシ IP になります。認証エンドポイントの IP レート制限をクライアント単位で機能させるには、同一ホスト上の `127.0.0.1` 経由（ホスト上の Caddy / Nginx・SSH リモートポートフォワード）なら `.env` に `TRUST_PROXY=loopback`、別 Docker コンテナ網（`reverse_proxy tesroid:8080`）や WireGuard 中継（`reverse_proxy <WG_HOME_IP>:9001`）など接続元ソケット IP が非ループバックになる構成では `TRUST_PROXY=true` を明示設定してください（既定は転送ヘッダー偽装防止のため `false`）。
   - **`TRUST_PROXY=true` 運用時の注意**: 転送ヘッダー偽装を防ぐため、Tesroid のポート（`9001` / `8080`）を外部や非信頼ネットワークへ直接公開しないでください（専用 Docker ネットワークで `ports:` を外す、またはファイアウォールで WireGuard インターフェースのみ許可する）。なお、`/api/metrics/*` および `/api/telemetry/*` のループバック免除は転送ヘッダー検出時に無効のまま安全側で維持されます。

> [!NOTE]
> **公開サブドメイン命名に関するセキュリティ注意（Certificate Transparency）**:
> Let's Encrypt 等の公的 CA が発行した TLS 証明書は、すべて公開ログ（Certificate Transparency）に記録されます。`tesroid.your-domain.com` のようなサービス名そのもののサブドメインは検索やスキャンで発見されやすいため、`<任意のサブドメイン>.your-domain.com` のように他者から推測されにくい名称を選ぶことを推奨します（あわせて PIN 認証と 10 回連続失敗時の自動ロックアウトも必ず有効な状態で運用してください）。

---

## 2. ネットワーク構築パターン（環境別）

ご自身の回線・サーバー環境に合わせて以下の **パターン A / B / C** から最適な方式を選択してください。

| パターン | 対象環境 | ルーターポート開放 | 難易度 | 特徴・推奨度 |
| :--- | :--- | :---: | :---: | :--- |
| **パターン A: 自宅サーバー + Caddy / Nginx** | 自宅サーバー（グローバル IP / DDNS） | **必要 (80/443)** | ★★☆ (普通) | **第 1 推奨**。無料・超低遅延・完全ローカル制御、外部サービスの規約リスクなし |
| **パターン B-1: 自宅サーバー + VPS リバースプロキシ中継** | 自宅サーバー（CGNAT / ポート開放不可） | **不要** | ★★☆ (普通) | **第 2 推奨（CGNAT 対策）**。自宅の GPU（VAAPI / NVENC）を活用しつつ VPS で HTTPS 終端 |
| **パターン B-2: クラウド VM / VPS 直接ホスト** | クラウド（さくら, ConoHa, AWS 等） | **不要（クラウド側設定）** | ★★☆ (普通) | **第 2 推奨**。自宅にサーバーを置けない方向け、回線が安定 |
| **パターン C（オプトイン / BYO）: 外向き外部リレー + WebRTC DataChannel** | 自宅サーバー（ポート開放不可・自宅 IP 非公開・VPS 不要） | **不要** | ★★★ (上級) | **オプトイン（完全 BYO）**。軽量 HTTP / SDP 交換のみ自前リレー経由、映像・音声は WebRTC P2P 直接転送（CDN に動画を通さない） |
| **非推奨: Cloudflare Tunnel / Quick Tunnels** | — | 不要 | ★☆☆ | **常用非推奨**。CDN 規約上の動画配信制限対象（[詳細・注意](#非推奨規約上の注意-cloudflare-tunnel--quick-tunnels)） |

---

### パターン A: 自宅サーバー + リバースプロキシ (Caddy / Nginx)

自宅にグローバル IP があり、ルーターでポート 80 / 443 のポートフォワーディングが可能な場合の **第 1 推奨構成** です。外部サービスを通過しないため、動画配信に関する規約制限を気にする必要がなく、低遅延で完全無料（独自ドメイン費用を除く／無料 DDNS 併用時はドメイン費用も無料）で運用できます。

> [!WARNING]
> **自宅グローバル IP 公開と Cloudflare プロキシ（オレンジクラウド）に関する注意**:
> - パターン A では DNS / DDNS が自宅のグローバル IP を直接指すため、Certificate Transparency ログ等でサブドメインが発見された場合、第三者が自宅サーバーへ直接到達し得ます（自宅 IP を非公開にしたい場合は [パターン B-1（VPS リバースプロキシ中継）](#b-1-自宅サーバー--vps-リバースプロキシ中継cgnat--二重ルーター対策) を選択してください）。
> - Cloudflare でドメインを管理している場合、自宅 IP を隠す目的で **プロキシ（オレンジクラウド）を有効にすると映像が Cloudflare CDN プロキシ経由となり、Cloudflare Tunnel と同じ動画配信規約制限の対象になります**。Cloudflare DNS とパターン A を併用する場合は、必ず **DNS only（グレークラウド）** に設定してください。

#### 1. ルーターのポート開放
- ルーターの管理画面を開き、外部ポート `80` および `443` を、Tesroid またはリバースプロキシが稼働するサーバーのローカル IP（例: `<SERVER_LOCAL_IP>`）へ転送（ポートフォワーディング）します。

#### 2. Caddy による自動 SSL 構成 (超簡単・推奨)
Caddy は Let's Encrypt / ZeroSSL の証明書取得・自動更新を完全自動化します。設定ファイルは数行で完結します。

`Caddyfile`:
```caddy
<your-subdomain>.your-domain.com {
    # 自動的に Let's Encrypt で HTTPS 証明書を取得・適用します

    reverse_proxy 127.0.0.1:9001 {
        # WebSocket Upgrade は Caddy が自動的にハンドリングします
        flush_interval -1
    }
}
```

##### セキュリティ分離構成の例（DDNS + 専用 Caddy + 専用 Docker ネットワーク）

同じ NAS 上で TeslaMate や DriveLens などの他サービスを動かしており、外部公開ポートから既存コンテナへ到達させたくない場合は、以下のように **Tesroid 専用の Docker ネットワークと専用 Caddy** で完全分離する構成が有効です：

```text
[ Tesla Browser ] ──(443/HTTPS)──> [ ルーター (443のみ開放) ] ──> [ 専用 Caddy ] ──(専用 Docker ネットワーク)──> [ Tesroid (8080) ]
                                                                                               ✕ (到達不可) [ TeslaMate 等 ]
```

- 無料 DDNS（DuckDNS 等）と組み合わせることで、外部プロキシサービスを通過せず完全無料で HTTPS 公開できます。
- Tesroid 側の `ports:` を外し、専用 Caddy と同一の外部隔離ネットワーク（例: `tesroid-edge`）のみに参加させることで、万が一の侵入時も NAS 内の他コンテナへの横展開を防げます（Caddy 側の転送先は `reverse_proxy tesroid:8080`）。この場合、接続元は Caddy コンテナの非ループバック IP となるため Tesroid 側の `.env` に `TRUST_PROXY=true` を設定してください（`ports:` を外して非信頼ネットワークから到達不能に保つことが前提）。

#### 3. Nginx による構成
既存の Nginx サーバーがある場合は、以下の設定スニペットを `/etc/nginx/conf.d/tesroid.conf` に追加します。

```nginx
# WebSocket コネクション用のマッピング
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name <your-subdomain>.your-domain.com;
    # HTTP から HTTPS への自動リダイレクト
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name <your-subdomain>.your-domain.com;

    # SSL 証明書パス (certbot / Let's Encrypt 等)
    ssl_certificate     /etc/letsencrypt/live/<your-subdomain>.your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/<your-subdomain>.your-domain.com/privkey.pem;

    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;

    location / {
        proxy_pass http://127.0.0.1:9001;
        proxy_http_version 1.1;

        # WebSocket 接続の必須設定
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;

        # クライアント実IPの透過
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # =========================================================
        # ⚠️ 超低遅延ストリーミングのための必須設定 (極めて重要)
        # =========================================================
        proxy_buffering off;             # プロキシ側のバッファリングを完全停止
        proxy_request_buffering off;
        proxy_read_timeout 86400s;       # 24時間切断防止
        proxy_send_timeout 86400s;
    }
}
```

---

### パターン B: クラウド VM / VPS

自宅回線が CGNAT・二重ルーター等でポート開放できない場合や、自宅に常時稼働サーバーを置かない場合の **第 2 推奨構成** です。Cloudflare CDN 等の動画配信規約制限を受けず、既存の公開済み Docker イメージ・マルチディスプレイ・Windows / NAS 運用をそのまま維持できます。

#### B-1: 自宅サーバー + VPS リバースプロキシ中継（CGNAT / 二重ルーター対策）

自宅の光回線（NURO光、マンション一括回線、IPv6 IPoE / MAP-E 等）でポート開放ができない場合に、**安価な VPS を HTTPS/WSS の中継点（リバースプロキシ）としてだけ使い、Tesroid 本体と GPU エンコードは自宅サーバーで動かす** 構成です。自宅から VPS へ外向きトンネルを張るため、自宅ルーターのポート開放は一切不要です。

```text
[ Tesla 車載ブラウザ ]
        │  HTTPS / WSS (443)
        ▼
[ VPS (Caddy / Nginx・Let's Encrypt) ]
        ▲
        │  外向きトンネル (SSH リモートポートフォワード または WireGuard)
        │  ※ 自宅側から張るため自宅ルーターのポート開放は不要
[ 自宅サーバー (Tesroid: 127.0.0.1:9001 / VAAPI・NVENC 活用) ]
```

> [!TIP]
> **VPS 選定の目安**:
> 中継用途のみであれば最小プラン（1 vCPU / 512 MB〜1 GB RAM）で十分です。動画ストリームが VPS を通過するため、月額転送量上限や帯域制限（例: 1 Mbps 視聴で約 0.45 GB/時）を事前にご確認ください。

##### 方法 1: SSH リモートポートフォワード（最軽量・設定が簡単）

1. **VPS 側**（ポート 22 / 80 / 443 のみ開放、9001 は外部公開しない）:
   DNS の A レコードを VPS の `<VPS_GLOBAL_IP>` へ向け、Caddy（`Caddyfile`）を次のように設定します。
   ```caddy
   <your-subdomain>.your-domain.com {
       reverse_proxy 127.0.0.1:9001 {
           flush_interval -1
       }
   }
   ```
   VPS の `/etc/ssh/sshd_config` は既定の `GatewayPorts no` のままで構いません（VPS 内部の `127.0.0.1:9001` でのみ待ち受けます）。

2. **自宅サーバー側**:
   SSH 鍵認証を設定した上で、以下のコマンド（常用時は `autossh` または `systemd` で自動再接続）を実行します。
   ```bash
   ssh -N \
     -o ServerAliveInterval=30 \
     -o ServerAliveCountMax=3 \
     -o ExitOnForwardFailure=yes \
     -R 127.0.0.1:9001:127.0.0.1:9001 \
     <VPS_USER>@<VPS_GLOBAL_IP>
   ```
   これで自宅サーバーの `127.0.0.1:9001`（Tesroid）が、暗号化された SSH トンネル経由で VPS の `127.0.0.1:9001` に接続されます。

##### 方法 2: WireGuard（自宅 → VPS 外向き接続・低オーバーヘッド）

SSH よりオーバーヘッドを下げ、WebSocket / 動画転送を安定させたい場合は WireGuard トンネルが適しています。

1. **VPS 側 `/etc/wireguard/wg0.conf`**（UFW で UDP `<WG_PORT>` / TCP `80, 443` を許可）:
   ```ini
   [Interface]
   Address = <WG_VPS_IP>/24
   ListenPort = <WG_PORT>
   PrivateKey = <VPS_PRIVATE_KEY>

   [Peer]
   PublicKey = <HOME_PUBLIC_KEY>
   AllowedIPs = <WG_HOME_IP>/32
   ```
2. **自宅サーバー側 `/etc/wireguard/wg0.conf`**:
   ```ini
   [Interface]
   Address = <WG_HOME_IP>/24
   PrivateKey = <HOME_PRIVATE_KEY>

   [Peer]
   PublicKey = <VPS_PUBLIC_KEY>
   Endpoint = <VPS_GLOBAL_IP>:<WG_PORT>
   AllowedIPs = <WG_VPS_IP>/32
   PersistentKeepalive = 25
   ```
   ※ `<WG_VPS_IP>` / `<WG_HOME_IP>` には、既存の LAN と重複しない任意のプライベートトンネルアドレスを割り当ててください。
3. **VPS 側 `Caddyfile`**:
   ```caddy
   <your-subdomain>.your-domain.com {
       reverse_proxy <WG_HOME_IP>:9001 {
           flush_interval -1
       }
   }
   ```
   自宅サーバーのファイアウォールでは、WireGuard インターフェース（`wg0`）から `<WG_HOME_IP>:9001` へのアクセスのみを許可し、LAN やインターネットへ直接ポート `9001` を晒さないようにしてください。この構成では接続元が `<WG_VPS_IP>`（非ループバック）となるため、クライアント単位の認証 IP レート制限を使う場合は `.env` に `TRUST_PROXY=true` を設定してください。

---

#### B-2: クラウド VM / VPS 直接ホスト

自宅にサーバーを置かず、VPS 上で Tesroid コンテナとリバースプロキシを直接動かす構成です。

##### 1. クラウド側のファイアウォール設定 (セキュリティグループ / UFW)
Tesroid コンテナのポート（`9001`）を直接インターネットに晒さず、**ポート `80` と `443` のみを外部公開** します。

```bash
# Ubuntu UFW の場合
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp    # SSH
sudo ufw allow 80/tcp    # HTTP (Let's Encrypt認証用)
sudo ufw allow 443/tcp   # HTTPS (Tesroid WebUI / WSS)
sudo ufw enable
```

##### 2. ドメインの A レコード設定
利用中の DNS サービスで、ドメインの A レコードに VPS のグローバル IP アドレスを登録します。
```text
<your-subdomain>.your-domain.com.  IN  A  <VPS_GLOBAL_IP>
```

##### 3. Caddy または Nginx の起動
パターン A と同様に Caddy または Nginx を起動すれば、即座に HTTPS 化された環境が完成します。

---

### パターン C（オプトイン / BYO）: 外向き外部リレー + WebRTC DataChannel

「自宅ルーターのポートを一切開けたくない」「自宅グローバル IP を DNS に公開したくない」「VPS を借りたくない」という方向けの **オプトイン上級構成（完全 BYO: Bring Your Own Infrastructure）** です。

```text
[ Tesla 車載ブラウザ ]
   │  1. HTTPS: 静的アセット / 認証 / SDP シグナリングのみ（動画は通さない）
   ▼
[ ユーザー自身の外部リレー (例: Cloudflare Workers + Durable Objects) ]
   ▲
   │  2. 外向き WSS 常時接続（自宅ルーターのポート開放不要・自宅 IP 非公開）
[ 自宅サーバー (Tesroid: TRANSPORT_MODE=webrtc + WEBRTC_SIGNALING_URL) ]
   │
   └──3. 映像 / 音声 / 入力: WebRTC DataChannel でブラウザと P2P 直接転送──▶ [ Tesla 車載ブラウザ ]
```

#### 仕組みと規約上の位置づけ
- **外向き接続のみ**: Tesroid 側からユーザー自身の外部リレーへ `wss://` で外向き接続を張るため、自宅ルーターのポート開放も自宅グローバル IP の公開も不要です。
- **動画は CDN を通さない**: 外部リレーを通過するのは静的 HTML/JS/CSS・PIN 認証・WebRTC の SDP / ICE シグナリング等の軽量 HTTP リクエストのみです。実際の H.264 映像・Opus 音声・タッチ入力は WebRTC DataChannel で自宅サーバーと車載ブラウザ間を直接（P2P）転送するため、Cloudflare Tunnel のような CDN 動画配信規約の制限対象になりません。
- **完全 BYO 原則**: Tesroid 公式が共有リレーサーバーや共有 TURN サーバーを提供することはありません。ユーザー自身が自分の Cloudflare アカウント等へリレーをデプロイして運用します。

#### 導入手順
1. **自前リレーのデプロイ**: 同梱のオプションテンプレート **[`deploy/relay-worker/`](../deploy/relay-worker/README.md)** を使い、ご自身の Cloudflare アカウントに Worker + Durable Object（WebSocket Hibernation API 対応）をデプロイし、共有シークレット `WEBRTC_RELAY_TOKEN` を設定します。
2. **Tesroid 側 `.env` の設定**:
   ```dotenv
   TRANSPORT_MODE=webrtc
   WEBRTC_SIGNALING_URL=wss://<your-relay-worker>.workers.dev/_relay/connect
   WEBRTC_RELAY_TOKEN=<Worker の WEBRTC_RELAY_TOKEN と同じランダム文字列>
   WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]

   # 任意: Symmetric NAT 対策で時限 TURN 発行 API（Cloudflare Realtime TURN 等）を併用する場合
   # WEBRTC_TURN_API_URL=https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
   # WEBRTC_TURN_API_TOKEN=<TURN API Token>
   # WEBRTC_TURN_TTL_SECONDS=3600
   ```
3. **ポート開放不要の初回セットアップ & デバイス認証 ON 手順**:
   - 初期状態（デバイス認証 OFF）のまま Worker URL（`https://<your-relay-worker>.workers.dev/`）へアクセスし、WebRTC なしで初回セットアップ（PIN 設定）を完了します。
   - PIN ログイン画面の右上メニュー →「設定・管理コンソール」→「一般・配信」→ デバイス認証ウィザードを開きます。リレー経由では `WEBRTC_SIGNALING_URL` の公開オリジンから管理用スマホ招待 QR が自動生成されるため、スマホで読み取って登録し、デバイス認証を **ON** にします。
4. **TURN 併用時の料金・セキュリティ注意と検証方法**:
   - **Cloudflare Realtime (Calls) TURN を使う場合**: 月 1,000 GB の無料枠を超えると **自動停止せず \$0.05/GB で従量課金** されます（クレジットカード登録必須・Spend limits 非対応）。第三者による帯域悪用を防ぐため、**必ずデバイス認証を ON にして運用** してください（Tesroid はデバイス認証 OFF または未承認端末に対して TURN 資格情報を返さず、外部 TURN API も呼び出しません）。
   - **Symmetric NAT 相当（100% TURN 経由）の疎通テスト**: URL に `?ice=relay`（`TRANSPORT_MODE=both` 時は `?transport=webrtc&ice=relay`）を付けて開くと、P2P を無効化して TURN 経路のみで開通・映像再生できるか確認できます。
   - **セキュリティと注意点**:
     - ブラウザからの HTTP リクエストはリレー経由で Tesroid へ到達するため、リレーが付与するクライアント実 IP（`cf-connecting-ip` 等）が自動的に認証レート制限へ渡されます（`/api/metrics/*`・`/api/telemetry/*` のループバック免除は常に無効化されます）。
     - 外部リレーは WebSocket Upgrade を中継せず `426 Upgrade Required` を返す設計のため、ブラウザは `TRANSPORT_MODE=webrtc` による WebRTC DataChannel 経由で接続します（従来の WebSocket フォールバックは使えません）。
     - 従量課金リスクをゼロにしたい場合は、Workers（Free）＋ STUN のみ、または定額 VPS 上の自前 `coturn` を `WEBRTC_ICE_SERVERS` へ設定してください。

---

### 非推奨・規約上の注意: Cloudflare Tunnel / Quick Tunnels

> [!WARNING]
> **Cloudflare Tunnel（Public Hostname）および Quick Tunnels（`*.trycloudflare.com`）は、日常運用の公開経路として推奨しません。**
>
> Cloudflare の利用規約（Service-Specific Terms「Content Delivery Network (Free, Pro, or Business)」）では、専用有料サービス（Stream / R2 等）を使用せずに **動画や大容量ファイルを Cloudflare の CDN プロキシ経由で配信する行為が制限対象** とされています。
>
> - **Public Hostname ルート**: Cloudflare Tunnel の Public Hostname は Cloudflare の CDN プロキシ層を経由するため、Free / Pro / Business プランでは上記制限の対象になります（**キャッシュを無効化しても回避できません**）。
> - **Quick Tunnels（`*.trycloudflare.com`）**: 公式上「一時的なテスト・開発用途向け」であり稼働保証（SLA）もないため、常用・無料運用の回避策にはなりません。
> - **Private network routes（WARP 経由）**: CDN 条項の制限対象外ですが、テスラ車載ブラウザ単体には WARP を導入できないため、Tesroid の標準構成（車載ブラウザ単体完結）では利用できません。
>
> 継続的な日常運用には、**[パターン A（自宅 Caddy / Nginx）](#パターン-a-自宅サーバー--リバースプロキシ-caddy--nginx)** または **[パターン B（VPS 中継 / VPS 直接ホスト）](#パターン-b-クラウド-vm--vps)** をご使用ください。

<details>
<summary>（後方互換・一時検証用）内蔵 cloudflared（<code>TUNNEL_TOKEN</code>）の仕様</summary>

既存の環境との後方互換性およびローカル検証のため、コンテナには現在も `cloudflared` が同梱されており、`.env` に `TUNNEL_TOKEN` を設定した場合のみ自動起動します（未設定・空欄であれば起動しません）。

- 単一コンテナ構成での Public Hostname 転送先は `HTTP` / `localhost:8080` です。
- `TUNNEL_TOKEN` は起動時に環境変数経由で `cloudflared` に渡され、アプリ本体および Chrome のプロセス環境からは `unset` されます。
- 上記 CDN 規約上の制限があるため、**本番・日常運用での利用は自己責任となり非推奨** です。可能な限りパターン A / B へ移行してください。

</details>

---

## 3. VPN (Tailscale 等) についての補足ナレッジ

「Tailscale や WireGuard で完全閉域網にしたい」というご要望をいただくことがありますが、**テスラ車載ブラウザ単体では VPN に接続できません**（テスラ OS 上にアプリをインストールできないため）。

どうしてもプライベート VPN 経由で通信したい場合は、以下の車内ルーター構成をとる必要があります：
```text
[ Tesla 車載モニター ]
        │ (Wi-Fi 接続)
        ▼
[ 車内ポータブルルーター (GL.iNet等) ] <-- ルーター内で Tailscale / WireGuard クライアントを常時稼働
        │ (セルラー回線 / スマホテザリング)
        ▼
[ 自宅 / クラウドサーバー (Tailscale サブネットルーター) ]
        ▼
[ Tesroid コンテナ ]
```
この構成をとる場合でも、テスラ車載ブラウザがセキュアコンテキストを要求するため、ローカル IP（`http://<SERVER_LOCAL_IP>`）直接アクセスでは WebCodecs が動作しません。
Tailscale の **MagicDNS + HTTPS 機能（`*.ts.net`）** を利用して有効な SSL 証明書付きドメインを割り当てる必要があります。

---

## 4. 疎通・動作確認チェックリスト

設定が完了したら、テスラ車からアクセスする前に PC / スマートフォンから以下の順に動作確認を行ってください。

- [ ] **1. HTTPS アクセス**:
  ブラウザで `https://<your-subdomain>.your-domain.com/` を開いた際、アドレスバーに鍵マーク（SSL証明書が有効）が表示されるか。
- [ ] **2. 初期セットアップウィザード (PIN 設定)**:
  初回アクセス時に PIN コード（半角数字 4〜8 桁）の設定画面が表示され、正常に登録完了できるか。
- [ ] **3. WebSocket (WSS) 接続**:
  ブラウザの DevTools（F12）➔「Network」タブ ➔「WS」フィルタで、WebSocket コネクションが `101 Switching Protocols` で接続継続されているか。
- [ ] **4. 映像・音声ストリーミング**:
  PIN 入力後、X11 仮想画面（Google Chrome）が `<canvas>` 上にスムーズに表示され、YouTube 等の音声が再生されるか。
- [ ] **5. テスラ車載ブラウザでのテスト**:
  テスラ車内のブラウザで URL を開き、動画が再生されること、Dレンジ（ギア投入）で走行しても動画が停止しないことを確認。
