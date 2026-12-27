# ドメインモデル: 認証・設定・永続データリセット（`auth` / `settings`）

<!-- 本書は DDD モデリング手続の合意記録であり、コードを含まない。要件の正典は docs/specs/01-auth-security.md・docs/specs/07-ui-hud-settings.md、層構造と Port 契約の正典は docs/architecture.md §2 にあり、本書はそれらに優先しない。 -->

## 1. コンテキスト定義とスコープ

- 責任:
  - `auth`（`server/src/domains/auth`）: PIN の bcrypt ハッシュ生成・照合（現行設定 PIN および V0.X レガシー PIN の共通照合）、ブルートフォースロックアウト永続化（`lockout.json`）、24 時間 TTL セッショントークン発行・失効管理、認証 IP レート制限（`AuthRateLimiter`）、オプトインの端末承認ゲート・管理用スマホ招待・遠隔解除（`DeviceAuthStore` / `/data/device-auth.json`）、および承認済み端末の PIN 省略記憶トークン検証（SHA-256 ハッシュのみ保持）。
  - `settings`（`server/src/domains/settings`）: サーバー一元設定（`settings.json`）の読み書き・バリデーション・プリセット展開、V0.X 残留データ（`config.json` / `browser-profile`）の検知、および Tesroid 管理ホワイトリスト項目のみの永続データ完全削除（Factory Reset）。
- スコープ外（明示的に他コンテキストへ委譲するもの）:
  - 稼働中 WS セッション切断（PIN 変更時全切断および端末遠隔解除時の対象 `deviceId` 限定切断）・エンコーダ停止・ブラウザ停止・プロセス終了タイマーの協調（`server/src/app/` のオーケストレーション層へ委譲）。
  - ファイルシステム I/O・Cookie ヘッダー処理・実クライアント IP 解決・プロセス終了の具体実装（`server/src/infra/` および `server/src/interfaces/` の Port / アダプタ実装へ委譲）。
- 対応ディレクトリ: `server/src/domains/auth`, `server/src/domains/settings`（共有正典は `shared/src/types/session.ts`・`shared/src/settings/`・`shared/src/auth/`）

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| V0.X 残留データ検知 | `detectLegacyData` / `LegacyDataStatus` | `settings.json` 未存在かつ `config.json` または `browser-profile` が存在する V0.X アップグレード直後の非互換残留状態 | `oldConfig`, `v1Migration` |
| 保存データ完全リセット | `wipeTesroidDataDirectory` / `FACTORY_RESET_DATA_ENTRIES` | `DATA_DIR` 直下の Tesroid 管理ホワイトリスト 7 項目のみを削除し、コンテナ再起動でオンボードガイドへ戻す操作 | `cleanAll`, `rmDataDir` |
| 認証ロックアウト | `LockoutManager` / `AuthLockoutStatus` | 連続 10 回の PIN 照合失敗でサービスを強制停止し、`lockout.json` 削除まで起動を拒否する保護機構 | `ban`, `rateLimit` |
| 認証 IP レート制限 | `AuthRateLimiter` | 認証・セットアップ・リセット・`/ws` 接続試行を同一送信元 IP あたり時間窓（60 秒 20 回）で制限する一時抑制機構（`LockoutManager` とは独立） | `lockout` |
| デバイス認証（端末承認ゲート） | `DeviceApprovalGate` / `DeviceAuthStore` | 承認済み端末 Cookie を持たないアクセスを PIN 検証前に遮断するオプトイン保護機構（既定 OFF） | `deviceLock`, `allowlist` |
| 承認済み端末 | `DeviceRecord`（`kind: "car" \| "admin"`） | 管理用スマホによる 6 桁確認コード承認または招待で登録された車載・管理端末 | `client`, `trustedUser` |
| ペアリング申請 | `PairingRequest` / `PairingState` | `/pair/` で発行される 6 桁確認コード申請（TTL 5 分・インメモリ管理）。状態遷移は `transitionPairingState` に集約 | `loginCode`, `otp` |
| 管理用スマホ招待 | `AdminInvite` | 設定画面でオンデマンド生成される 1 回限り・TTL 10 分の招待（サーバーは SHA-256 ハッシュのみ保持） | `adminLink`, `qrToken` |
| 端末記憶トークン | `DeviceTrustToken` | `pinless: true` の承認済み端末の初回 PIN 認証成功時に発行する記憶トークン（`HttpOnly` Cookie 保持、サーバーは SHA-256 ハッシュのみ永続化） | `autoLoginPassword`, `savedPin` |
| User-Agent プリセット管理 | `UserAgentSettings` / `CustomUserAgentPreset` / `reconcileUserAgentReferences` | グローバル UA プリセット ID・カスタムプリセット一覧（最大 20 件）・お気に入り別 `userAgentPresetId` の単一軸モデルと、削除時の参照整合（仕様 07 §2.3・§2.4） | `siteUaMap`, `uaOverride` |

## 3. ドメインイベントとコマンド

| 名称 | 種別（command / event） | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 起動時レガシー検知 | command | `ServerCoordinator.initialize()` | `DataDirectoryPort` | `settings`（`detectLegacyData`） | 不可（起動前ブートストラップ判定であり配信・電源 FSM 開始前に完結） |
| V0.X 残留データリセット | command | `POST /api/system/reset-legacy` | `pin?: string` | `auth` + `settings`（`SystemResetHandlers`） | 不可（軽量待機モードで完結しプロセス終了） |
| 稼働中完全リセット | command | `POST /api/system/factory-reset` | `pin: string`（プライマリ権威必須・セカンダリ 403） | `auth` + `settings`（`SystemResetHandlers`） | 不可（全サブシステム停止後にデータ削除しプロセス終了） |
| PIN 照合（汎用） | command | `verifyPin` / `resetLegacyData` / `factoryReset` | `pin`, `expectedHash` | `AuthService` / `LockoutManager` | 不可（認証ドメイン固有のステートレス照合＋ロックアウト永続化） |
| レート制限検査 | command | HTTP 認証ルート / `/ws` ゲートウェイ | クライアント IP, 現在時刻 | `AuthRateLimiter` | 不可（`LockoutManager` と分離した一時ウィンドウ計数） |
| 管理スマホ招待発行・消費 | command | 設定 UI（プライマリ権威） / `/pair/admin/` | 招待トークン（ハッシュ照合） | `DeviceAuthStore` | 不可（オンデマンド生成・1 回限り消費） |
| ペアリング申請・承認・拒否・期限切れ | event | `/pair/` / `/pair/admin/` / `Clock` | 6 桁コード, 申請元ヒント, 端末名 | `DeviceAuthStore` | `shared/src/auth/pairing-fsm.ts` の単一純粋遷移関数 `transitionPairingState` に集約（Plan 009 Phase 2） |
| 端末遠隔解除 | command | `/pair/admin/` | `deviceId` | `DeviceAuthStore` | 不可（解除後は `app` 層経由で対象 `deviceId` の WS 接続のみ `4401` 切断） |
| 端末記憶トークン発行・検証・全失効 | command | WS `PRIMARY` / `DEVICE` / `SECONDARY_DEVICE`・`POST /api/auth/verify-device`・PIN 変更 | `deviceId`, `trustToken` | `DeviceAuthStore` | 不可（SHA-256 ハッシュ比較・PIN 変更時に全失効） |

## 4. 集約と不変条件

### 集約: 認証・ロックアウト（`AuthService` / `LockoutManager`）

- 集約ルート: `AuthService`（`server/src/domains/auth/auth-service.ts`）
- 内部メンバー: `LockoutManager`, `SessionTokenStore`, `PasswordHasher`（`bcryptjs`）
- 不変条件（常に真でなければならない制約）:
  1. 平文 PIN およびトークンをログ・エラー応答・ステータス API へ露出しない。
  2. 現行 PIN 認証・V0.X 旧 PIN 照合・稼働中完全リセットの再検証はすべて単一の `verifyPinAgainstHash` を経由し、連続失敗カウンタと 10 回ロックアウト保護を一貫適用する。
  3. 有効な PIN 変更および完全リセット実行時は、発行済みの全セッショントークンを即時失効させる。PIN 変更時は `app` 層（`SettingsHandlers`）経由で `SessionServicePort.revokeAllSessionsForReauth()` と `PowerControllerPort.onPrimaryDisconnected()` を協調させ、接続中の全 WebSocket セッションを通常クローズ（`1000`）で切断する。
- 状態変更経路: `AuthService` の公開メソッド経由のみ。

### 集約: 端末承認ゲート・記憶端末（`DeviceAuthStore` / Plan 009 Phase 2〜3）

- 集約ルート: `DeviceAuthStore`（`server/src/domains/auth/device-auth-store.ts`、永続ファイル `/data/device-auth.json`）
- 内部メンバー: `AtomicJsonStore`, `Clock`, 承認済み端末一覧（`DeviceRecord[]`）、インメモリ `PairingRequest` / `AdminInvite`
- 不変条件（常に真でなければならない制約）:
  1. デバイス認証は既定 `enabled: false`（管理用スマホ招待 QR も既定では非表示・オンデマンド生成）。有効な `admin` 端末 1 台以上 **かつ** `car` 端末 1 台以上が登録されるまで有効化を拒否する（初回有効化は `completeOnboarding` で車両登録とゲート ON を原子的に実行）。
  2. ゲート有効時、未承認リクエストは PIN 照合や `lockout.json` 更新へ到達させず HTTP `401` で遮断する。
  3. `cookieSecret` および `trustToken` の平文はログ・ステータス応答へ出力せず、サーバー永続化は `trustTokenSha256` のみとする（招待トークンもハッシュのみインメモリ保持）。
  4. PIN 変更時はメモリ上の全 `trustTokenSha256` を同期クリアした上で永続化し、次回接続時の PIN 省略ログインを即座に失効させる。
  5. デバイス認証の ON / OFF 操作は車載設定エンドポイント（`PUT /api/auth/device-gate`・`completeOnboarding`）に一元化し、管理用スマホ画面（`/pair/admin/`）には切替 API および状態確認カードを公開しない。また「ホーム画面に追加（Web アプリ化）」は OS の Cookie 領域分離により非対応とし、標準ブラウザのブックマーク運用のみを案内する。OFF 化およびオンボーディング途中キャンセル時の `setGateEnabled(false)` は全登録端末・保留中ペアリング申請・未使用招待をクリアして `cookieSecret` を再生成し、残存データ有無にかかわらず PIN 省略ログイン（HTTP `verify-device` / WS `DEVICE` / `SECONDARY_DEVICE` の発行・判定・検証）は `enabled === true` のときのみ許可する。
  6. 端末解除（`revoke`）時は当該 `deviceId` のみ無効化し、`app` 層経由でその `deviceId` に紐づく発行済みセッショントークン・保留中およびアクティブ WS 接続を同時失効・`4401` で切断する（`PRIMARY` 解除時は他の承認済み `SECONDARY_STREAMING` の先頭 1 台を `ACTING_PRIMARY` へ昇格させ視聴を継続）。
  7. `device-auth.json` は `FACTORY_RESET_DATA_ENTRIES` に含める。スマホ紛失時は `/data/device-auth.json` を削除してコンテナ再起動すればゲートのみ安全解除できる。
- 状態変更経路: `DeviceAuthStore` の公開メソッドおよび `transitionPairingState` 経由のみ。

### 集約: 設定・永続データリセット（`SettingsService` / `factory-reset`）

- 集約ルート: `SettingsService`（`server/src/domains/settings/settings-service.ts`）および純粋ドメイン手順 `detectLegacyData` / `wipeTesroidDataDirectory`（`server/src/domains/settings/factory-reset.ts`）
- 内部メンバー: `AtomicJsonStore`, `DataDirectoryPort`
- 不変条件（常に真でなければならない制約）:
  1. `settings.json` が存在する場合は `legacyDataDetected = false` とし、V2 稼働済み環境を誤ってレガシー扱いしない。
  2. `legacyDataDetected = true` の待機モードでは Chrome・エンコーダ・テレメトリを起動せず、`POST /api/setup` は HTTP `409` で拒否する。
  3. 完全削除の対象は `shared/src/types/session.ts` の `FACTORY_RESET_DATA_ENTRIES`（`config.json`, `browser-profile`, `settings.json`, `chrome-profile`, `lockout.json`, `device-auth.json`, `telemetry`）に厳格限定し、`DATA_DIR` マウントポイント自体およびユーザーの任意ファイルは絶対に削除しない。
  4. `NodeDataDirectoryStore` は単一パスセグメント検証および `path.dirname` 照合によりパストラバーサルを構造的に拒否する。
  5. `userAgent` 設定はビルトイン 3 種（`default` / `windows` / `android`、読取専用）＋カスタム最大 20 件で管理し、カスタムプリセット削除または無効 ID 検出時は `reconcileUserAgentReferences` により `globalPresetId` を `default` へ、該当お気に入りの `userAgentPresetId` を `null`（グローバルに従う）へ自動修復する。旧 `settings.json`（`userAgent` 未定義）からの初回移行時のみ、既存の他お気に入りを保持したまま `id === "tver"`（UA 未指定）へ `"windows"` を補完し、`userAgent` 定義済みの設定では再付与しない。
- 状態変更経路: `SettingsService` / `SystemResetHandlers` 経由のみ。

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `LegacyDataStatus` | `legacyDataDetected`, `legacyPinRequired`, `legacyPinHash` | すべて `readonly`。起動時スナップショットとして不変 |
| `FACTORY_RESET_DATA_ENTRIES` | 固定 7 エントリ配列 | `shared/src/types/session.ts` の `as const` 単一正典 |
| `SystemResetResponse` | `ok`, `restarting` | `readonly` DTO |
| `UserAgentSettings` / `ResolvedUserAgent` | `globalPresetId`, `customPresets`, `userAgent`, `userAgentMetadata` | `shared/src/settings/user-agent.ts`・`user-agent-resolver.ts` の純粋解決モデル。URL ホスト一致（`www.` / `play.` 等のサブドメイン吸収）でお気に入り別 UA を解決 |

- 他コンテキストへ公開する DTO / イベント / Port:
  - `shared/src/types/session.ts`: `SystemStatusResponse`（`legacyDataDetected`, `legacyPinRequired`）、`SystemResetResponse`、`FACTORY_RESET_DATA_ENTRIES`
  - `server/src/domains/auth/ports.ts`: `AuthServicePort`（`verifyPinAgainstHash` を含む）、`PinCheckResult`
  - `server/src/infra/data-dir.ts`: `DataDirectoryPort`

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約（Port 名 / DTO / イベント） | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| `app`（`ServerCoordinator` / `SystemResetHandlers`） | 上位 → 本コンテキスト | `AuthServicePort`, `SettingsRepository`, `detectLegacyData`, `wipeTesroidDataDirectory` | §2.1 層間依存（`app` → `domains`） |
| `session` / `browser` / `encoder` | `app` 協調経由 | 稼働中完全リセット時に `WS_CLOSE_CODE.NORMAL` 切断および `stopAll()` / `stop()` を `SystemResetHandlers` が調停（ドメイン間直参照なし） | §2.3 `SessionServicePort` / `BrowserControlPort` / `EncoderControlPort` |
| `client`（`SystemResetSlice` / `LegacyResetView` / `AppModalsView`） | HTTP REST 経由 | `GET /api/status`, `POST /api/system/reset-legacy`, `POST /api/system/factory-reset` | §1.3 クライアント・サーバー境界 |

## 7. 未決事項

なし（Plan 009 で追加する要件は `docs/specs/01-auth-security.md`・`02`・`07`・`08`・`09` および `docs/plans/009-security-hardening-and-logging.md` にてオーナー合意・記録済み）。
