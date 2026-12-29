# 仕様書 01: 認証・セキュリティ・初期セットアップ

> 関連: PR #102, Issue #101

## 1. 概要と目的

インターネットへセルフホスト公開される専用クラウドブラウザに対し、不正アクセスおよび総当たり攻撃を確実に遮断しつつ、テスラ車載ディスプレイのタッチ操作のみで迷わず初回導入・認証・接続復帰ができる認証およびオンボーディング基盤を提供する。

---

## 2. 機能要件（入力・処理・出力・状態遷移）

### 2.1 PIN 認証 & セッション管理
- **PIN 形式**:
  - 入力: 半角数字 `0〜9` のみで構成される 4〜8 桁の文字列（`^\d{4,8}$`）。
  - 保存: コスト係数 `10` の bcrypt ハッシュとして永続化し、平文の PIN は永続化および外部返却しない。
- **セッション発行・維持・失効**:
  - PIN 認証成功時、暗号学的に安全なランダム 32 バイト（64 文字の 16 進数文字列）のセッショントークンを発行する。
  - トークンの有効期限（TTL）は **24 時間（86,400,000 ms）** とし、期限切れトークンは検証時に拒否するほか、10 分周期でメモリ上から定期掃討する。
  - セッション状態はサーバーのメモリ上のみに保持し、サーバー再起動時はすべての既存トークンを失効させる。
  - クライアントは取得したトークンおよびセッションロールをブラウザのタブ単位セッションストレージに保持し、WebSocket 再接続時の自動再認証（`TOKEN:<token>`）および REST API の `Authorization: Bearer <token>` 認証に使用する。
- **エンドポイント認証境界**:
  - **認証不要（公開）**: システム状態取得（`GET /api/status`）、ヘルスチェック（`GET /api/health`）、オンラインヘルプ情報取得（`GET /api/help`）、初期セットアップ（`POST /api/setup`、完了後は 403、V0.X 残留検知時は 409）、V0.X 残留データ初期化（`POST /api/system/reset-legacy`、残留未検知時は 409）、PIN 検証（`POST /api/auth/verify`）、2 鍵 Cookie 検証（`POST /api/auth/verify-device`）、WebRTC ICE 設定取得（`GET /api/webrtc/ice-config`、`deviceGate` ON 時は未承認 401）、静的フロントエンド配信。
  - **Bearer トークン必須**: 設定取得（`GET /api/settings`）、電源・ブラウザ状態取得（`GET /api/power/status`）、ブラウザナビゲーション。
  - **プライマリ権威必須（`PRIMARY` または昇格中 `ACTING_PRIMARY`、セカンダリは HTTP `403`）**: 設定更新（`PUT /api/settings`、PIN 変更含む）、システム電源・ライフサイクル制御（`POST /api/power/*`）、配信リセット（`POST /api/stream/reset`）、保存データ完全リセット（`POST /api/system/factory-reset`）。
  - **ループバック免除（リモートは Bearer 必須）**: 品質メトリクス取得 API（`/api/metrics/*`）および詳細テレメトリ API（`/api/telemetry/*`）はループバック接続を免除し、外部接続には Bearer トークンを要求する。
  - **WebSocket（`/ws`）**: 未認証状態で認証チャンネル以外のメッセージを受信した場合は認証要求（`AUTH_REQUIRED`）を返す。セットアップ未完了状態で接続された場合でも、有効な 4〜8 桁 PIN が送信された場合は初回 PIN 登録・セットアップ完了としてそのままプライマリセッションを確立することを許容する。
  - **認証チャンネル（`0x12`）の冪等性**: クライアントは 1 つの接続試行に対して認証フレームを最大 1 回のみ送信する（接続確立時の即時送信と `AUTH_REQUIRED` への応答送信のいずれか一方のみとし、二重送信しない）。サーバーはセッションが既に確立済みの接続で受信した 2 枚目以降の認証フレームを無視し、再認証・セッション置換（`SESSION_CONFLICT` / クローズ `4009`）・PIN 連続失敗カウンタの減少をいずれも起こさない。ただし `AUTH_FAILED` 後の明示的な PIN 再入力など、ユーザー操作による新たな認証試行は新しい接続試行として扱い、この単一送信ガードに阻害されない（同一ソケットを再利用する実装へ変更する場合も、認証試行の開始ごとにガードは再設定される）。
- **PIN 更新（`PUT /api/settings`）**:
  - 入力が未指定または空文字の場合は現在の PIN を維持する。
  - 非空かつ 4〜8 桁の半角数字でない場合は HTTP `400` で拒否する。
  - 有効な更新時はハッシュを書き換え、連続失敗カウンタを `0` にリセットするとともに、**発行済みの既存セッショントークンをすべて即時失効** させ、接続中の全 WebSocket セッションを通常クローズ（`1000`）で切断して再認証を要求する（セッション継続トークンも破棄し、`ACTING_PRIMARY` 昇格は起こさず電源管理へプライマリ不在を通知する）。変更を実行したクライアントは応答受理と同時に設定モーダルを閉じ、トークン・セッションストレージを破棄して WebSocket を切断した上で PIN 入力画面へ遷移する。他の接続中クライアントも切断後の旧トークン再認証失敗（`AUTH_FAILED`・`remainingAttempts: null`）でセッション情報を破棄し、ロックアウト画面へ誤遷移せず PIN 入力画面へ復帰する。
- **設定画面の再認証 UI**:
  - トークン未保持状態で設定画面を開く際の PIN 再認証は、ネイティブダイアログ（`window.prompt()`）を使用せず、画面上の **アプリ内ソフトウェア PIN テンキーモーダル** で再認証を行う。

### 2.2 ブルートフォース・セキュリティロックアウト
- **状態定義と遷移**:
  - `NORMAL`（連続失敗回数 `0〜9`）→ PIN 検証失敗のたびに失敗回数を +1 し、最終失敗時刻とともにロックアウト状態ファイル（`lockout.json`）へ即時永続化する。
  - 連続失敗回数が **10 回** に達した時点で `LOCKED` 状態（`isLocked: true`）へ遷移し、`lockout.json` を永続化した上で接続中の全 WebSocket ソケットへポリシー違反クローズコード **`1008` (`POLICY_VIOLATION`)** を送信し、**200 ms 後** にサーバープロセスを終了コード `1` で強制停止する。
  - `NORMAL` 状態中に正しい PIN で認証成功した場合、または設定画面から有効な PIN に更新した場合は、連続失敗回数を `0`・`isLocked: false` へリセットする。
- **認証 IP レート制限（`AuthRateLimiter`、Plan 009 Phase 1 / Plan 010 Phase 2〜3）**:
  - `POST /api/auth/verify`・`POST /api/auth/verify-device`・`POST /api/setup`・`POST /api/system/reset-legacy`・`/ws` アップグレード接続試行・`POST /api/webrtc/signal`（`TRANSPORT_MODE=webrtc | both` 時）に対し、同一送信元クライアント IP あたり **60 秒間に 20 回** を超過した場合、HTTP **`429 Too Many Requests`**（`Retry-After` ヘッダー付き、WS はアップグレード拒否）を返す。
  - `AuthRateLimiter` は `LockoutManager`（10 回連続 PIN 失敗）とは独立し、超過時は `lockout.json` の失敗回数を加算しない。超過発生時は IP を含めない構造化ログ `auth_rate_limited` を記録する。
  - 実クライアント IP 解決は環境変数 `TRUST_PROXY`（既定 `false`、`loopback` / `true` オプトイン）に従う。`false` 時は `X-Forwarded-For` 等の転送ヘッダーを無視して偽装を防止する（メトリクス・テレメトリのループバック免除は転送ヘッダー検出時に免除しない既存ルールを維持）。
  - 外向き外部リレー（Plan 010 Phase 3）経由で `app.inject()` へ注入されるリクエストでは、リレーが付与した接続元クライアント IP（`clientIp`、未指定時も非ループバック扱い）を `AuthRateLimiter` のレート制限キーとして適用し、`/api/metrics/*`・`/api/telemetry/*` のループバック免除は決して発動させない。
- **起動時ガード**:
  - サーバー起動時に `lockout.json` を検証し、`isLocked === true` または `consecutiveFailures >= 10` の場合は一切のサービスを提供せず即時終了コード `1` で停止する。ロック解除には管理者による **永続ボリューム内の `lockout.json` の削除およびその後のコンテナ再起動が必須** である旨を手順書および画面案内へ明記する。
  - V0.X 形式の `lockout.json`（`lastFailureAt` が未存在で `lastFailureTimestamp` が有効な Date 範囲内の非負安全整数）は読み込み時に正規化し（`0` は `lastFailureAt: null`、正の整数は ISO-8601 文字列へ変換）、未ロック状態（`isLocked === false` かつ `consecutiveFailures < 10`）であれば失敗回数を引き継いで起動を継続する。ロック済み・JSON 破損・未知/不正スキーマ時は従来どおり fail-closed で即時終了コード `1` とする。
  - 起動時ガードで終了コード `1` により停止する際は、終了直前に必ず構造化エラーログ（`auth_lockout_startup_blocked`：`level: "error"`、`reason`、`filePath`、解除手順 `recovery`）を出力する。
- **クライアントのロックアウト検知と接続障害分離**:
  - PIN 入力画面では、残り試行可能回数が **5 回未満（1〜4 回）** になった時点で残回数表示を警告色（赤）へ切り替える。
  - 状態 API が `consecutiveFailures >= 10` を返却した場合、PIN 検証応答または WebSocket 認証失敗応答が `remainingAttempts` を数値で返却しその値が `<= 0` の場合（トークン失効など PIN 試行回数に紐づかない認証失敗は `null` を返し、ロックアウト画面のトリガーにならない——仕様 02 §2.1）、もしくは WebSocket がクローズコード **`1008`** で切断された場合、クライアントは WebSocket を閉じてロックアウト画面へ遷移し、管理者向けの解除手順（`lockout.json` 削除が必須である旨）を表示する。
  - `GET /api/status` への通信がネットワーク障害またはサーバー停止により失敗した場合は、PIN 入力画面（残回数 10）へ誤フォールバックせず、「サーバーに接続できません（ロックアウトによる停止中、または起動中の可能性があります）」の専用接続エラー画面（再試行ボタン付き）を表示する。

### 2.3 初期セットアップ & オンボーディング
- **画面フロー**:
  - 初回アクセス時（`isSetupCompleted === false`）は 2 ステップのセットアップウィザードを起動する。
    - **Step 1（オンボーディングガイド）**: 公的 CA による HTTPS/SSL 公開が必須である旨、アプリの基本機能概要、タッチ操作・仮想キーボード入力方法、常設 HUD の操作説明（`24 / 30 / 60 FPS`、`0.25M〜2.0M`）、後席待機モードの概要を案内する。
    - **Step 2（初期設定フォーム）**: 認証 PIN コード（必須・半角数字 4〜8 桁）、タイムゾーン（既定 `Asia/Tokyo`、ほか `UTC` / `America/New_York` / `America/Los_Angeles`）、**サーバー負荷プリセット**（稼働エンコーダバックエンドに適合するプリセット）、および **クライアント負荷プロファイル**（`standard` / `lightweight`）をそれぞれ独立して選択し `POST /api/setup` へ送信する（許可ドメイン項目および言語選択欄は設けない）。
  - 完了後は PIN 入力画面へ遷移する。オンボーディングガイド自体は PIN 入力画面の右上メニューからいつでもモーダルとして再表示できる。
- **初期セットアップ API（`POST /api/setup`）契約**:
  - `isSetupCompleted === true` の状態での呼び出しはすべて **HTTP `403`** で拒否する。
  - 必須の PIN が形式不正の場合は **HTTP `400`** を返す。
  - `timezone` は 64 文字以内の有効な IANA タイムゾーン文字列（`Intl.DateTimeFormat` で検証）のみ許可し、不正値・形式外が送信された場合は `PUT /api/settings` と統一して **HTTP `400`** で拒否する（未指定時は既定 `Asia/Tokyo`）。
  - システム表示言語は環境変数設定（既定 `ja-JP`）に従い、セットアップフォームからは変更しない。
  - `allowedDomains` 機能は仕様から削除する。
- **サーバー負荷プリセット & クライアント負荷プロファイルの初期設定（および後方互換 `qualityPreset`）**:
  - 初期セットアップ Step 2 では、設定画面（[07-ui-hud-settings.md](07-ui-hud-settings.md) §2.4）と同一のプリセット体系を用い、**サーバー負荷プリセット (`serverPreset`)** と **クライアント負荷プロファイル (`clientProfile`)** をそれぞれ独立して選択できるようにする（新設定種別は増やさず、サーバー側の既存設定項目へ初期値を展開するショートカットとして動作する）。
  - 先行バッファ深度を含むすべての設定はサーバー側に一元保存し（車両ブラウザ側の `localStorage` は廃止）、クライアントは接続時にサーバーから読み出す。
  - **サーバー負荷プリセット (`serverPreset`)**: 稼働バックエンドに適合する非カスタムプリセットのみ受理し、未知値・`custom`・バックエンド非適合値は **HTTP `400`** で拒否する。
    - GPU 環境（NVENC / VAAPI）: `high`（最大辺 1920・VAAPI 圧縮 4）、`balanced`（既定: 最大辺 1280・VAAPI 圧縮 7）、`low_power`（最大辺 960・VAAPI 圧縮 7）。
    - CPU 環境（`software`）: `cpu_balanced`（既定: 最大辺 1280・`veryfast`）、`cpu_low_power`（最大辺 960・`ultrafast`）。
  - **クライアント負荷プロファイル (`clientProfile`)**: `standard` または `lightweight`（大小文字無視トリム対応）を受理し、未知値・`custom` は **HTTP `400`** で拒否する。
    - `standard`（既定 / MCU3 推奨）: 倍率 `1.0`・FPS 選択肢 `[24,30,60]`・初期 FPS `30`・映像ビットレート `1.0M`・表示拡大率 `100%`・先行バッファ深度 `10000 ms`。
    - `lightweight`（MCU2 向け）: 倍率 `0.65`・FPS 選択肢 `[24,30]`・初期 FPS `24`・映像ビットレート `0.5M`・表示拡大率 `70%`・先行バッファ深度 `2000 ms`。
  - **後方互換 (`qualityPreset`)**: 既存の 3 択（`high` / `standard` / `lightweight`・大小文字無視トリム対応・未知値は **HTTP `400`**）も引き続き受理し、`serverPreset` / `clientProfile` が併記された場合は個別指定側で上書きする。
  - セットアップ保存後、稼働中のブラウザ表示拡大率・エンコーダ設定・エンコード出力寸法へ即時反映する。各反映処理は互いに障害分離し、いずれかまたは複数が失敗してもセットアップ完了（HTTP `200`）は成功させる。
  - UI 上に「この選択は設定画面内の各項目の初期値を設定するショートカットであり、セットアップ後も設定画面からいつでも個別に変更可能である」旨を明記する。

### 2.4 V0.X 残留データ検知 & 永続データ完全リセット（Factory Reset）
- **V0.X 残留検知条件**:
  - サーバー起動時に `${DATA_DIR}/settings.json` が未存在（V2 未セットアップ）かつ `${DATA_DIR}/config.json` または `${DATA_DIR}/browser-profile` が存在する場合、`legacyDataDetected: true` と判定する。
  - `${DATA_DIR}/config.json` に有効な bcrypt ハッシュ形式の `pinHash`（`isSetupCompleted === true`）が含まれる場合は `legacyPinRequired: true` とし、破損または未設定の場合は `legacyPinRequired: false` とする。
  - `GET /api/status` は `legacyDataDetected` および `legacyPinRequired` を返却する。
- **残留検知時の軽量待機モード**:
  - `legacyDataDetected === true` の場合、起動時に Chrome・エンコーダ・テレメトリを起動せず、最小限の HTTP サーバー（`/api/status`・`/api/health`・`/api/system/reset-legacy`・静的フロントエンド）のみで待機し、プロファイルへのファイルロックを回避する。
  - V0.X ボリュームに `config.json` / `browser-profile` とともに未ロックの V0.X 形式 `lockout.json` や `telemetry/`、および旧 `docker-compose` 由来の環境変数が残存していても起動クラッシュせず軽量待機モードへ移行し、既存の失敗回数を引き継いだまま `POST /api/system/reset-legacy` でリセットを完了できる。
  - この状態での `POST /api/setup` は **HTTP `409`** で拒否する。
- **V0.X 残留リセット API（`POST /api/system/reset-legacy`）**:
  - `legacyDataDetected === false` の場合は **HTTP `409`** で拒否する。
  - `legacyPinRequired === true` の場合はリクエスト本文の `pin` を旧 `config.json` の bcrypt `pinHash` と照合する（空・欠落は HTTP `400`、不一致はロックアウト失敗回数を加算し HTTP `401`・残回数付き、10 回到達でロックアウト停止）。
  - 承認後、ホワイトリスト（`config.json`, `browser-profile`, `settings.json`, `chrome-profile`, `lockout.json`, `device-auth.json`, `telemetry`）のみを `${DATA_DIR}` 配下から完全削除し、HTTP `200`（`{ ok: true, restarting: true }`）を返却した **200 ms 後** にサーバープロセスをクリーン終了（終了コード `0`）してコンテナ再起動を促す。
- **稼働中の保存データ完全リセット API（`POST /api/system/factory-reset`）**:
  - プライマリ権威（`PRIMARY` または昇格中 `ACTING_PRIMARY`、セカンダリは HTTP `403`）を必須とし、リクエスト本文の `pin` による現在の PIN 再検証を要求する（空・欠落は HTTP `400`、不一致はロックアウト失敗回数を加算し HTTP `401`・残回数付き）。
  - 検証成功後、アクティブな全 WebSocket セッションを切断し、エンコーダおよびブラウザを停止した上で上記ホワイトリスト項目を `${DATA_DIR}` 配下から完全削除し、HTTP `200`（`{ ok: true, restarting: true }`）返却の **200 ms 後** にサーバープロセスをクリーン終了（終了コード `0`）する。

### 2.5 デバイス認証（端末承認ゲート）& 管理用スマホ（既定 OFF・オプトイン / Plan 009 Phase 2）
- **目的と既定状態**: Certificate Transparency 公開ログ等から URL が発見された場合でも、未承認端末を PIN 検証や `lockout.json` 更新へ一切到達させず、10 回誤入力によるロックアウト DoS を遮断する。状態は `${DATA_DIR}/device-auth.json` に永続化し、**既定は `enabled: false`（OFF）**、管理用スマホ招待 QR も **既定では生成・表示しない**。
- **管理用スマホ招待（オンデマンド生成・状態検知）**:
  - プライマリ権威認証済みの設定画面操作時のみ、1 回限り・有効期限 **10 分** の招待 URL・`inviteId`・SVG QR コード（外部通信なし）を生成する（サーバーは招待トークンの SHA-256 ハッシュのみインメモリ保持、上限 5 件）。
  - `GET /api/auth/admin-invite/:id/status`（プライマリ権威必須）により、招待が `pending` / `consumed` / `expired` / `unknown` のいずれかを検知できる。
  - `/pair/admin/` から招待を消費すると、署名済み管理 Cookie `tesroid_admin`（`HttpOnly; Secure; SameSite=Strict; Path=/pair/; Max-Age=34560000`）を発行する。
- **有効化不変条件と初回オンボーディング（`complete-onboarding`）**:
  - デバイス認証の有効化（`enabled: true`）は **管理用スマホ 1 台以上 かつ 承認済み車載端末 1 台以上** が登録されている場合のみ許可し、どちらか欠けている場合は HTTP `400` で拒否する（`ADMIN_DEVICE_REQUIRED` / `CAR_DEVICE_REQUIRED`）。
  - `POST /api/auth/device-gate/complete-onboarding`（IP レート制限＋プライマリ権威必須）は、既に PIN 認証済みのプライマリセッション上で管理用スマホ 1 台以上を確認した上で、**PIN 再入力なしで** 現在の車載ブラウザの承認登録（既存 `tesroid_device` がある場合は再利用、既定端末名 `車載ブラウザ`、任意で `deviceName` / `pinless`）、`tesroid_device`（および `pinless: true` 時は `tesroid_trust`）の `HttpOnly; Secure; SameSite=Strict` Cookie 発行、および `enabled: true` 永続化を原子的に実行する（端末名はあとから `/pair/admin/` で変更可能）。
- **ゲート境界（`enabled: true` 時）**:
  - 有効な署名済み車載 Cookie `tesroid_device=<deviceId>.<HMAC-SHA256>`（`HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=34560000` ローリング更新）を持たないリクエストは、`GET /`（および `GET /index.html`）を **`302 /pair/`** へ転送し、`GET /api/status`・`POST /api/setup`・`POST /api/system/reset-legacy`・`POST /api/auth/verify`・`POST /api/auth/verify-device`・`/ws`・`GET /api/webrtc/ice-config`・`POST /api/webrtc/signal` を **PIN 照合・`lockout.json` 更新・Answer SDP 生成・TURN 発行なしで即 HTTP `401`（`code: "DEVICE_UNAPPROVED"`）** で拒否する（`GET /api/health` と `/pair/*` のみ許可）。WebRTC クライアントは `401 DEVICE_UNAPPROVED` を受け取ると再接続ループせず終端 `4401 DEVICE_REVOKED` として扱い `/pair/` へ遷移する。
- **6 桁確認コード承認フロー**:
  - 未承認端末が `/pair/` を開くと、**6 桁確認コード**（TTL **5 分**、最大 20 件、状態遷移は `shared/src/auth/pairing-fsm.ts` に集約）を発行して大きく表示する。
  - 管理用スマホの `/pair/admin/` には申請コード・有効期限・申請時刻・ブラウザ/OS 概要ヒント・概算接続元ヒントを表示する。承認時は対象端末へ `tesroid_device` Cookie を発行し、車側が自動で `/` へ遷移する（端末名変更・遠隔解除も管理画面で実行可）。
- **遠隔解除・完全リセット・緊急復旧**:
  - デバイス認証の ON / OFF 操作は車載ブラウザの設定画面（`PUT /api/auth/device-gate`・`POST /api/auth/device-gate/complete-onboarding`）に一元化する。管理用スマホ画面（`/pair/admin/`）には ON / OFF 切替を持たせず、`PUT /pair/api/admin/gate` は提供しない。
  - 管理画面で端末を解除（`revoke`）すると即座に無効化し、当該 `deviceId` の Cookie に加え**当該端末へ発行済みの全セッショントークン（一時切断中を含む）および未認証保留中の `/ws` 接続も即座に失効・コード `4401` で切断**する（他ディスプレイは維持）。
  - デバイス認証を OFF にすると（`PUT /api/auth/device-gate { enabled: false }`）、`enabled: false` への変更と同時に登録済み管理用スマホ・承認済み車載端末・保留中ペアリング申請・未使用招待をすべて破棄し、`cookieSecret` を再生成して既存 Cookie を無効化する。さらに応答で `tesroid_device`・`tesroid_trust` を `Max-Age=0` で失効させる。
  - 初期セットアップの Step 2（QR 待機中）または Step 3（車両登録確認中）でキャンセルしたとき、およびウィザード途中で設定モーダルを閉じたときは、`PUT /api/auth/device-gate { enabled: false }` を呼び出して半端に登録された管理用スマホ・未使用の招待 QR・`cookieSecret`（`tesroid_admin`）を即時破棄する。
  - `FACTORY_RESET_DATA_ENTRIES` に `device-auth.json` を含める。管理用スマホ紛失時は `/data/device-auth.json` を削除してコンテナ再起動することでデバイス認証のみを安全解除できる（`settings.json` と Chrome プロファイルは保持）。

### 2.6 承認済み端末の PIN 省略ログイン（2 鍵 HttpOnly Cookie / Plan 009 Phase 3）
- **有効条件**: PIN 省略ログインの発行・判定・検証はすべて **デバイス認証が有効（`enabled === true`）** であることを前提とする。`enabled === false` のときは残存データや既存 Cookie があっても常に無効（発行なし・`devicePinlessEligible: false`・`DEVICE_NOT_TRUSTED`）とする。
- **端末別 `pinless` 設定**: 管理用スマホの `/pair/admin/` で承認済み車載端末ごとに `pinless`（ON / OFF）を切り替えられる（点検・修理預け時に一時的に `false` へ戻す運用を想定）。
- **二重鍵発行と認証**:
  - `pinless: true` の承認済み端末が初回 PIN 認証に成功すると、32 バイトランダム記憶トークンを発行し `tesroid_trust` Cookie（`HttpOnly; Secure; SameSite=Strict; Path=/`）として保存する。サーバーは SHA-256 ハッシュのみ `/data/device-auth.json` に永続化する。
  - 次回接続時は WS ハンドシェイクヘッダーの 2 つの `HttpOnly` Cookie（`tesroid_device` + `tesroid_trust`）と `DEVICE`（プライマリ接続）または `SECONDARY_DEVICE`（セカンダリ接続、`ACTING_PRIMARY` 稼働時は `4009` 拒否）認証フレームで認証する（JS から秘密値は読めない）。
  - 設定画面を PIN 画面から直接開く場合は、`POST /api/auth/verify-device` で同じ 2 鍵 Cookie を検証し、セットアップ完了済みかつ未ロック状態に限り当該 `deviceId` に紐づく `PRIMARY` Bearer トークンを `Cache-Control: no-store` 付きで発行する。
  - 未信頼・無効・`pinless: false` の場合は WS で `AUTH_FAILED`（`reason: "DEVICE_NOT_TRUSTED"`, `remainingAttempts: null`）、HTTP で `401 DEVICE_NOT_TRUSTED` を返し、`lockout.json` の失敗回数を消費せず PIN 画面へフォールバックする。
- **失効と明示停止時の抑止**:
  - PIN 変更時（`PUT /api/settings`）は全端末の記憶トークンを同期クリアして永続化する。端末解除時は当該端末の記憶トークンを即時削除する。
  - HUD「停止」による明示切断時はタブ内フラグ（`#paused=1`）で自動ログインを抑止し、PIN 画面の「PIN なしで接続」ボタンで手動再開できるようにする。

---

## 3. 非機能要件・制約条件

- **完全タッチオンリー制約**: 車載画面には物理キーボードやマウスが存在しないため、PIN 入力、設定再認証 PIN モーダル、セットアップウィザード、オンボーディングガイドの操作・モーダル閉じはすべて画面タップのみで完結しなければならない。ネイティブ `window.prompt()` / `window.confirm()` を使用してはならない。
- **WebCodecs セキュアコンテキスト要件**: クライアントは公的 CA 証明書による HTTPS / WSS 配信を前提とし、初回ガイドでその要件を明確に案内する。
- **機密非露出**: 平文 PIN およびトークンはログ、エラー応答、ステータス API に出力しない。

---

## 4. 判明しているエッジケースとエラー時の振る舞い

1. **セットアップ未完了時の PIN 検証要求（`POST /api/auth/verify`）**: 認証は HTTP `401` で拒否するが、まだ PIN が設定されていないためブルートフォース失敗回数は加算しない。
2. **空または欠落した PIN での検証要求**: リクエスト不正として HTTP `400` を返し、失敗回数は加算しない。
3. **非空かつ形式外の PIN での検証要求**: 試行消費として失敗回数を加算し HTTP `401`（残回数付き）を返す。
4. **設定ファイルの JSON 破損**: 起動時に設定ファイルが破損していた場合、デフォルト設定へフォールバックし、PIN 未設定の初期セットアップ状態から安全に再起動できるようにする。
5. **ソフトウェアエンコーダ環境で品質 3 択の「最高品質」選択時**: VAAPI 固有のパラメータをエンコーダへ渡さず、有効な CPU プリセットへ安全にマップする。
6. **ロックアウト中の再起動・通信不能**: ロックアウト時は `1008` クローズまたは `lockout.json` 起動ガードで停止し、クライアントは誤って残回数 10 の入力画面へ戻らず接続エラー／ロックアウト画面へ留まる。

---

## 5. 受け入れ条件（テスト観点）

- **AC-01 (PIN 形式制約 & 変更時トークン全失効)**:
  - **Given** 初期セットアップまたは設定変更で PIN を送信するとき、および既存セッションが接続中の状態
  - **When** 3 桁・9 桁・英字・記号・全角数字など `^\d{4,8}$` に一致しない値を送信する／正しい形式の新しい PIN へ変更する
  - **Then** 形式外は HTTP `400` で拒否され、4〜8 桁の半角数字のみ受理され、有効な PIN 変更後は発行済みの全セッショントークンが即時失効する。
- **AC-02 (セッション TTL と WebSocket 初回設定)**:
  - **Given** 正しい PIN で認証しセッショントークンを取得した状態、および未セットアップ状態で WebSocket へ直接 4〜8 桁 PIN を送信した場合
  - **When** 24 時間以上経過した後に同じトークンで再認証を試みる／未セットアップ状態で有効 PIN を WS 送信する
  - **Then** 期限切れトークンは拒否され、未セットアップ時の WS 有効 PIN は初期設定完了としてプライマリセッションを確立する。
- **AC-03 (ブルートフォース保護・クローズコード 1008・永続ロック)**:
  - **Given** セットアップ完了後の運用状態
  - **When** 誤った PIN を連続して 10 回入力する、または `/api/status` が通信不能となる
  - **Then** 5 回未満で警告表示となり、10 回連続失敗で接続ソケットへコード `1008` を送出して `lockout.json` 永続化後に終了コード `1` で停止し、`lockout.json` 削除まで起動不可となり、`/api/status` 通信不能時は専用エラー画面を表示する。
- **AC-04 (セットアップ完了後 403 ガード & 不正入力 400 統一)**:
  - **Given** 未セットアップおよびセットアップ完了後のサーバー
  - **When** 未完了時に不正 `timezone`、未知・非適合 `serverPreset`、未知 `clientProfile`、または未知 `qualityPreset` を送信する／完了後に `POST /api/setup` を再実行する
  - **Then** 未完了時の不正値は HTTP `400` で拒否され、完了後の再実行は HTTP `403` で拒否される。
- **AC-05 (サーバー／クライアント負荷プリセットの個別初期設定と他端末同期)**:
  - **Given** 未セットアップ状態のサーバー（GPU 稼働またはソフトウェア稼働）
  - **When** オンボード Step 2 または `POST /api/setup` で `serverPreset`（例: `low_power` / `cpu_low_power`）と `clientProfile`（例: `standard` / `lightweight`）を個別に選択して完了し、その後車載ブラウザで接続する（または後方互換 `qualityPreset` を送信する）
  - **Then** サーバー設定へ選択したサーバー負荷プリセット（`preset`・`maxSize`・VAAPI/x264 設定）とクライアント負荷プロファイル（`clientProfile.active`・FPS・ビットレート・拡大率・先行バッファ深度）が一元保存され、車載ブラウザ接続時にサーバーから同一設定が読み出され、一部ライブ反映が失敗してもセットアップ応答は HTTP `200` で完了する。
- **AC-06 (タッチ専用再認証モーダル & オンボーディングガイド)**:
  - **Given** 未認証状態で設定ボタンを押下したとき、および PIN 画面・初回ステップ 1
  - **When** 設定アイコンをタップする／ガイド表示と閉じ操作を行う
  - **Then** `window.prompt()` は一切表示されずアプリ内ソフトウェア PIN テンキーモーダルが表示され、ガイドはタップのみで遷移・開閉できる。
- **AC-07 (静的フロントエンド配信: `/` の無認証・毎回再検証)**:
  - **Given** ビルド済みクライアント（`client/dist`）が配置されたサーバーと、Bearer トークンを保持しない未認証状態
  - **When** `GET /` を実行する
  - **Then** `index.html` を HTTP `200`・`text/html`・`Cache-Control: no-cache`（毎回再検証）で返し、認証を要求しない。
- **AC-08 (認証フレームの単一送信: クライアント)**:
  - **Given** 接続確立時にサーバーが `AUTH_REQUIRED` をプッシュする WebSocket 接続と、認証待ちの PIN を保持するクライアント
  - **When** 接続確立と `AUTH_REQUIRED` 受信が同一接続内で発生する
  - **Then** クライアントの認証フレーム送信は接続試行あたり最大 1 回であり、`AUTH_REQUIRED` 応答が後到着しても二重送信しない。
- **AC-09 (ハッシュ付き assets の長期不変キャッシュ)**:
  - **Given** ビルド済みクライアント（`client/dist`）が配置されたサーバー
  - **When** `GET /assets/index-<hash>.js` を実行する
  - **Then** HTTP `200`・正しい MIME・長期不変キャッシュ（`max-age=31536000, immutable`）で返す。
- **AC-10 (API 以外の未知パスの SPA 書き換え禁止)**:
  - **Given** ビルド済みクライアント（`client/dist`）が配置されたサーバー
  - **When** API 以外の未知パスを実行する
  - **Then** JSON `404` のまま据え置き、ディープリンクの SPA 書き換えは行わない。
- **AC-11 (認証フレームのサーバー側冪等)**:
  - **Given** セッション確立済みの同一 WebSocket 接続
  - **When** 有効な認証フレームが 2 枚連続で届く
  - **Then** サーバーは 2 枚目以降を無視し、セッション置換・`SESSION_CONFLICT` / クローズ `4009`・PIN 連続失敗カウンタの減少は発生せず、初回に確立したセッションと発行トークンが有効なまま継続する。
- **AC-12 (タブトークンの実ブラウザ永続化と再接続時自動再認証)**:
  - **Given** `sessionStorage` が Window プロトタイプアクセッサとして定義される実行環境（実ブラウザ）で、デフォルトバッキングエンドの機能検出を行う
  - **When** プライマリログイン成功後、非終端クローズ（例: `1006`）を伴う WebSocket 自動再接続が発生する
  - **Then** 発行トークンとロールがタブ単位セッションストレージの固定キーに実際に永続化され（デフォルトバッキングエンドが no-op にならない）、再接続時に PIN 画面へ戻らず `TOKEN` 認証フレームが自動送信される。ページ再読み込み後も同一タブでは同トークンによる自動ログインが試行される。
- **AC-13 (V0.X 残留データ検知と軽量待機モード)**:
  - **Given** `${DATA_DIR}/settings.json` が未存在で、`${DATA_DIR}/config.json`（有効な bcrypt `pinHash` あり）または `${DATA_DIR}/browser-profile` が存在する起動状態
  - **When** サーバーを初期化し、`GET /api/status` と `POST /api/setup` を呼び出す
  - **Then** `GET /api/status` は `legacyDataDetected: true`（有効 `pinHash` ありなら `legacyPinRequired: true`）を返し、エンコーダプローブや通常設定ロードを行わず、`POST /api/setup` は HTTP `409` で拒否される。
- **AC-14 (V0.X 残留リセットの旧 PIN 照合・ホワイトリスト完全削除・再起動)**:
  - **Given** V0.X 残留データ（`config.json`・`browser-profile`・その他ユーザー任意ファイル）が配置された待機モードのサーバー
  - **When** `POST /api/system/reset-legacy` へ誤った旧 PIN を送信し、続いて正しい旧 PIN を送信する
  - **Then** 誤 PIN は HTTP `401`（残回数付き・失敗回数加算）で拒否され、正 PIN でホワイトリスト対象のみが完全削除され（対象外ファイルは保持）、HTTP `200`（`{ ok: true, restarting: true }`）返却後にプロセス終了がスケジュールされる。残留なし時は HTTP `409` で拒否される。
- **AC-15 (稼働中の保存データ完全リセット)**:
  - **Given** セットアップ完了済みで Bearer 認証済みの稼働中サーバー
  - **When** `POST /api/system/factory-reset` へ誤った PIN を送信し、続いて現在の正しい PIN を送信する
  - **Then** 未認証は `401`、誤 PIN は `401`（失敗回数加算）で拒否され、正 PIN でアクティブセッション切断・エンコーダ/ブラウザ停止・ホワイトリスト項目完全削除が行われ、HTTP `200`（`{ ok: true, restarting: true }`）返却後にプロセス終了がスケジュールされる。
- **AC-16 (V0.X 形式 lockout.json の未ロック読み込みと失敗回数引き継ぎ)**:
  - **Given** `lastFailureAt` が未存在で `lastFailureTimestamp`（`0` または正の整数）を持つ未ロックの V0.X 形式 `lockout.json`（`isLocked: false` かつ `consecutiveFailures < 10`）
  - **When** サーバー起動時に `LockoutManager` で `lockout.json` を読み込み、必要に応じて失敗回数を加算する
  - **Then** プロセス終了せず `lastFailureAt` を正規化（`0` は `null`、正の整数は ISO-8601）して起動し、既存の `consecutiveFailures` および `remainingAttempts` を引き継ぐ。
- **AC-17 (起動時ロックアウト・破損による fail-closed 終了時の構造化エラーログ)**:
  - **Given** ロック済み（`isLocked: true` または `consecutiveFailures >= 10`）・JSON 破損・または不正スキーマの `lockout.json`
  - **When** サーバー起動時に起動時ガードを実行する
  - **Then** fail-closed で終了コード `1` により停止する直前に、`reason`・`filePath`・`recovery`（`lockout.json` 削除手順）を含む構造化エラーログ `auth_lockout_startup_blocked` を出力する。
- **AC-18 (V0.X ボリューム全体と旧 compose 環境変数でのアップグレード起動・初期化完了)**:
  - **Given** `config.json`・`browser-profile`・未ロックの V0.X 形式 `lockout.json`・`telemetry/` が揃った旧ボリュームと V0.X compose 由来環境変数が与えられたサーバー
  - **When** サーバーを初期化し、`GET /api/status` と `POST /api/system/reset-legacy` を実行する
  - **Then** 起動クラッシュやエンコーダプローブを行わず軽量待機モードへ移行し、旧失敗回数を引き継いだ `legacyDataDetected: true` を返し、正しい旧 PIN でのリセット完了後にプロセス終了（終了コード `0`）がスケジュールされる。
- **AC-19 (PIN 変更時のサーバー側全 WS 切断・トークン失効と非昇格)**:
  - **Given** プライマリおよびセカンダリの WebSocket セッションが接続中のサーバー
  - **When** 有効な新 PIN で `PUT /api/settings { pin: "5678" }` を実行する／空文字 `pin: ""` で実行する
  - **Then** 有効な更新時は全トークンを失効させるとともに全アクティブ WS セッションを通常クローズ（`1000`）で切断し（`ACTING_PRIMARY` 昇格や `1008` ロックアウトは起こさず、セッション継続トークンも破棄して電源管理へプライマリ不在を通知する）、`pin: ""` の空送信ではセッションもトークンも維持する。
- **AC-20 (PIN 変更時のクライアント自動 PIN 画面復帰・再生停止と残回数保持)**:
  - **Given** 設定モーダルを開いた変更元クライアントおよび他接続中クライアント（自動再接続で旧トークンが `AUTH_FAILED { reason: "INVALID_TOKEN", remainingAttempts: null }` となる端末）
  - **When** 変更元で `PUT /api/settings { pin: "5678" }` が成功する／他端末が再接続で旧トークン失効を受ける
  - **Then** 双方ともモーダルを閉じ、トークン・セッションストレージを破棄・WS 切断（`wsStatus: "DISCONNECTED"`）・再生を `STANDBY` 化した上でロックアウト画面へ誤遷移せず残回数を保持して PIN 入力画面へ復帰する。
- **AC-21 (認証 IP レート制限と転送ヘッダー偽装耐性)**:
  - **Given** `TRUST_PROXY=false`（既定）のサーバーと注入 `Clock`
  - **When** 同一 IP から 60 秒以内に `POST /api/auth/verify`（または `/ws`）を 21 回試行する（途中に異なる `X-Forwarded-For` を付与）
  - **Then** 21 回目が HTTP `429`（`Retry-After` 付き）で拒否され、`lockout.json` の連続失敗回数は加算されず、60 秒経過後に再試行可能となる。
- **AC-22 (デバイス認証の既定 OFF・有効化条件・オンデマンド QR 招待)**:
  - **Given** 初期状態のサーバー（`device-auth.json` 未作成または `enabled: false`）
  - **When** 管理用スマホ 0 台または承認済み車載端末 0 台のままゲート有効化を試みる／プライマリ権限で招待発行 API を呼び 2 回消費する
  - **Then** いずれか 0 台での有効化は HTTP `400` で拒否され、既定で QR 招待は発行されず、明示発行した招待は 10 分 TTL かつ `inviteId` を返し 1 回目の消費のみ成功（2 回目は `404`）する。
- **AC-23 (デバイス認証有効時の未承認遮断とロックアウト DoS 防止)**:
  - **Given** `enabled: true` で稼働中のサーバーと署名済み `tesroid_device` Cookie を持たない端末
  - **When** `GET /`・`GET /api/status`・`/ws`・`POST /api/auth/verify` へアクセスする
  - **Then** `GET /` は `302 /pair/` へ転送され、`GET /api/status`・`/ws`・`POST /api/auth/verify` は HTTP `401` で拒否され、`lockout.json` の失敗回数は変化しない。
- **AC-24 (6 桁確認コード発行と管理用スマホ承認)**:
  - **Given** `/pair/` で発行した有効期限 5 分以内の 6 桁確認コードと `tesroid_admin` Cookie を持つ管理端末
  - **When** 管理端末で申請情報（コード・期限・時刻・ブラウザ/OS 概要ヒント）を確認して承認する
  - **Then** 承認された車載端末へ `HttpOnly; Secure; SameSite=Strict` の `tesroid_device` Cookie が発行されて `/` へ到達可能となり、期限切れコードは承認できない。
- **AC-25 (端末遠隔解除・Factory Reset 連携・緊急復旧)**:
  - **Given** デバイス認証有効中の承認済み端末と永続化済み `device-auth.json`
  - **When** 管理端末で解除する／Factory Reset を実行する／`device-auth.json` 削除後に再起動する
  - **Then** 解除端末の Cookie・発行済み Bearer トークン・保留中 WS は即時拒否または `4401` 切断され、Factory Reset ホワイトリストに `device-auth.json` が含まれ、ファイル削除後の再起動ではデバイス認証が OFF で復帰する。
- **AC-26 (2 鍵 HttpOnly Cookie による PIN 省略ログインと PIN 変更時全失効)**:
  - **Given** `pinless: true` の承認済み端末（初回 PIN 成功で `tesroid_trust` Cookie 発行済み）
  - **When** 次回 `DEVICE` フレームで認証する／PIN を変更後に再度 `DEVICE` フレームで認証する
  - **Then** 初回は PIN なしでプライマリ認証に成功し、PIN 変更後は記憶トークンが全失効して `DEVICE_NOT_TRUSTED`（`remainingAttempts: null`・失敗回数非消費）となり PIN 入力を要求する。
- **AC-27 (端末別 `pinless` 切替と明示停止時の自動ログイン抑止)**:
  - **Given** 記憶済み `pinless: true` 端末
  - **When** 管理画面で `pinless: false` へ切り替える／HUD「停止」で明示切断する
  - **Then** `pinless: false` 時は `DEVICE_NOT_TRUSTED` で PIN 必須となり、明示切断時は `#paused=1` により自動ログインが抑止され PIN 画面へ留まる。
- **AC-28 (初回ガイド付きオンボーディング: スマホ登録検知と PIN 再入力なしの車両登録・同時有効化)**:
  - **Given** デバイス認証 OFF 状態・プライマリ認証済みクライアント
  - **When** 管理スマホ未登録のまま `POST /api/auth/device-gate/complete-onboarding` を呼び出し、続けて招待発行・消費前後の状態 API を確認した上で `{ pinless: true }`（`pin`・`deviceName` なし）で呼び出す
  - **Then** 管理スマホ未登録時は HTTP `400`（`ADMIN_DEVICE_REQUIRED`）で拒否され、招待状態は `pending` から `consumed` へ遷移し、消費後の呼び出しでは PIN 再入力なしで既定名 `車載ブラウザ` の承認登録と `HttpOnly; Secure; SameSite=Strict` の `tesroid_device`・`tesroid_trust` 発行、および `enabled: true` への遷移が原子的に完了する。
- **AC-29 (デバイス認証 OFF 時の全登録端末・Cookie・PIN 省略の完全初期化)**:
  - **Given** 管理用スマホ・承認済み車載端末（`pinless: true`・記憶トークン発行済み）が登録され、デバイス認証が ON のサーバー（および `enabled: false` のまま旧データに記憶トークンが残存する状態）
  - **When** `PUT /api/auth/device-gate { enabled: false }` を実行する、`PUT /pair/api/admin/gate` を呼び出す、あるいは `enabled: false` 状態で `GET /api/status`・`POST /api/auth/trust`・WS `DEVICE` 認証を試行する
  - **Then** OFF 操作時は `enabled: false` かつ登録端末数 `0 / 0` に初期化され、`cookieSecret` 再生成により旧 Cookie・未使用招待・保留中ペアリング申請がすべて無効化され、応答に `Max-Age=0` の失効 `Set-Cookie`（`tesroid_device`・`tesroid_trust`）が付与される。`PUT /pair/api/admin/gate` は `404` を返し、`enabled: false` 時は残存データがあっても PIN 省略ログインは常に無効となる。
- **AC-30 (オンボーディング途中キャンセル時の半端登録管理スマホ・未使用招待の即時破棄)**:
  - **Given** デバイス認証が `enabled: false` の状態で Step 2 の招待 QR を発行したサーバー（管理スマホが `/pair/api/admin/enroll` で仮登録済み、または未消費の状態）
  - **When** `PUT /api/auth/device-gate { enabled: false }` を実行する
  - **Then** `adminCount` は `0` に戻り、`cookieSecret` 再生成により仮登録スマホの `tesroid_admin` Cookie は `/pair/api/admin/state` で即座に HTTP `401` となり、未使用の招待トークンは `/pair/api/admin/enroll` で HTTP `404` となる。
- **AC-31 (`POST /api/auth/verify-device` による記憶済み端末の無 PIN トークン発行と未信頼時の非消費フォールバック)**:
  - **Given** セットアップ完了済み・未ロック状態で、`pinless: true` の記憶済み 2 鍵 Cookie を持つ端末および未信頼（または `pinless: false`）端末
  - **When** `POST /api/auth/verify-device` を呼び出す
  - **Then** 記憶済み端末には `Cache-Control: no-store` 付きで `deviceId` 束縛の `PRIMARY` Bearer トークンが HTTP `200` で発行され（`GET /api/settings` で受理）、未信頼端末には HTTP `401`（`code: "DEVICE_NOT_TRUSTED"`）が返り `lockout.json` の失敗回数は加算されない。
- **AC-32 (WS `SECONDARY_DEVICE` による記憶済み端末の無 PIN セカンダリ接続と未信頼時フォールバック)**:
  - **Given** セットアップ完了済み・未ロック状態で、`pinless: true` の記憶済み 2 鍵 Cookie を持つ端末（プライマリ不在時および稼働時）および未信頼端末
  - **When** WS へ `SECONDARY_DEVICE:` 認証フレームを送信する
  - **Then** 記憶済み端末はプライマリ不在時に `SECONDARY_STANDBY`・稼働時に `SECONDARY_STREAMING` で認証され（`ACTING_PRIMARY` 稼働時は `4009` 拒否）、未信頼端末は `AUTH_FAILED`（`reason: "DEVICE_NOT_TRUSTED"`, `remainingAttempts: null`）となり失敗回数を消費しない。
- **AC-33 (`POST /api/webrtc/signal` における IP レート制限とデバイス認証ゲート遮断)**:
  - **Given** `TRANSPORT_MODE=webrtc` または `both` で稼働中のサーバー（`TRUST_PROXY=false` および `deviceGate` 有効状態を含む）
  - **When** 同一 IP から 60 秒以内に `POST /api/webrtc/signal` を 21 回試行する／`deviceGate` 有効時に未承認端末から `POST /api/webrtc/signal` を呼び出す
  - **Then** 21 回目は HTTP `429`（`Retry-After` 付き・`lockout.json` 非消費）で拒否され、未承認端末は PeerConnection・Answer SDP を生成せず即 HTTP `401`（`code: "DEVICE_UNAPPROVED"`）で遮断される。
- **AC-34 (WebRTC DataChannel 接続での 2 鍵 Cookie 引き継ぎ認証と遠隔解除 `4401` 即時切断)**:
  - **Given** `TRANSPORT_MODE=webrtc` または `both`・デバイス認証有効状態で、記憶済み 2 鍵 `HttpOnly` Cookie（`tesroid_device`・`tesroid_trust`）を付与して `POST /api/webrtc/signal` で確立した DataChannel セッション
  - **When** DataChannel 上で `DEVICE` / `SECONDARY_DEVICE` 認証フレームを送信する、および接続中に管理画面から当該端末を遠隔解除（`revoke`）する
  - **Then** WS 接続と同等に PIN 省略認証が成立し、遠隔解除時はクローズコード封筒経由で即座にコード `4401`（`DEVICE_REVOKED`）がクライアントへ伝搬・切断される。
- **AC-35 (外向き外部リレー経由の `clientIp` レート制限と非ループバック扱い)**:
  - **Given** `TRANSPORT_MODE=both`・外向き外部リレー接続済みのサーバー（注入 `Clock` 付き）
  - **When** リレー RPC 封筒経由で同一 `clientIp` から 60 秒以内に `POST /api/webrtc/signal` を 21 回試行し、さらに未認証で `GET /api/metrics/summary` を呼び出す
  - **Then** 21 回目は HTTP `429`（`Retry-After` 付き・`lockout.json` 非消費）で拒否され、`GET /api/metrics/summary` は `app.inject()` 経由でもループバック免除とならず HTTP `401` で拒否される。
- **AC-36 (外向き外部リレー経由の未承認端末遮断と 2 鍵 Cookie 認証・遠隔解除 `4401`)**:
  - **Given** `TRANSPORT_MODE=both`・`deviceGate` 有効・外向き外部リレー接続済みのサーバー
  - **When** リレー経由で未承認端末から `POST /api/webrtc/signal` を呼び出す／承認済み 2 鍵 `HttpOnly` Cookie 付きで DataChannel を確立し管理画面から遠隔解除する
  - **Then** 未承認端末は Answer SDP を返さず即 HTTP `401`（`lockout.json` 非消費）で遮断され、承認済み端末は PIN 省略認証後に遠隔解除でコード `4401` が即時伝搬・切断される。

---

## 6. 要確認事項

本仕様書に関する未解決の確認事項はありません（すべて方針確定済み）。
