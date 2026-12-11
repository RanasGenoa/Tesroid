# ドメインモデル: 認証・設定・永続データリセット（`auth` / `settings`）

<!-- 本書は DDD モデリング手続の合意記録であり、コードを含まない。要件の正典は docs/specs/01-auth-security.md・docs/specs/07-ui-hud-settings.md、層構造と Port 契約の正典は docs/architecture.md §2 にあり、本書はそれらに優先しない。 -->

## 1. コンテキスト定義とスコープ

- 責任:
  - `auth`（`server/src/domains/auth`）: PIN の bcrypt ハッシュ生成・照合（現行設定 PIN および V0.X レガシー PIN の共通照合）、ブルートフォースロックアウト永続化（`lockout.json`）、24 時間 TTL セッショントークン発行・失効管理。
  - `settings`（`server/src/domains/settings`）: サーバー一元設定（`settings.json`）の読み書き・バリデーション・プリセット展開、V0.X 残留データ（`config.json` / `browser-profile`）の検知、および Tesroid 管理ホワイトリスト項目のみの永続データ完全削除（Factory Reset）。
- スコープ外（明示的に他コンテキストへ委譲するもの）:
  - 稼働中 WS セッション切断・エンコーダ停止・ブラウザ停止・プロセス終了タイマーの協調（`server/src/app/coordinator-reset-handlers.ts` のオーケストレーション層へ委譲）。
  - ファイルシステム I/O およびプロセス終了の具体実装（`server/src/infra/data-dir.ts`・`atomic-store.ts`・`process.ts` の Port 実装へ委譲）。
- 対応ディレクトリ: `server/src/domains/auth`, `server/src/domains/settings`（共有正典は `shared/src/types/session.ts`・`shared/src/settings/`）

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| V0.X 残留データ検知 | `detectLegacyData` / `LegacyDataStatus` | `settings.json` 未存在かつ `config.json` または `browser-profile` が存在する V0.X アップグレード直後の非互換残留状態 | `oldConfig`, `v1Migration` |
| 保存データ完全リセット | `wipeTesroidDataDirectory` / `FACTORY_RESET_DATA_ENTRIES` | `DATA_DIR` 直下の Tesroid 管理ホワイトリスト 6 項目のみを削除し、コンテナ再起動でオンボードガイドへ戻す操作 | `cleanAll`, `rmDataDir` |
| 認証ロックアウト | `LockoutManager` / `AuthLockoutStatus` | 連続 10 回の PIN 照合失敗でサービスを強制停止し、`lockout.json` 削除まで起動を拒否する保護機構 | `ban`, `rateLimit` |
| User-Agent プリセット管理 | `UserAgentSettings` / `CustomUserAgentPreset` / `reconcileUserAgentReferences` | グローバル UA プリセット ID・カスタムプリセット一覧（最大 20 件）・お気に入り別 `userAgentPresetId` の単一軸モデルと、削除時の参照整合（仕様 07 §2.3・§2.4） | `siteUaMap`, `uaOverride` |

## 3. ドメインイベントとコマンド

| 名称 | 種別（command / event） | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 起動時レガシー検知 | command | `ServerCoordinator.initialize()` | `DataDirectoryPort` | `settings`（`detectLegacyData`） | 不可（起動前ブートストラップ判定であり配信・電源 FSM 開始前に完結） |
| V0.X 残留データリセット | command | `POST /api/system/reset-legacy` | `pin?: string` | `auth` + `settings`（`SystemResetHandlers`） | 不可（軽量待機モードで完結しプロセス終了） |
| 稼働中完全リセット | command | `POST /api/system/factory-reset` | `pin: string`（プライマリ権威必須・セカンダリ 403） | `auth` + `settings`（`SystemResetHandlers`） | 不可（全サブシステム停止後にデータ削除しプロセス終了） |
| PIN 照合（汎用） | command | `verifyPin` / `resetLegacyData` / `factoryReset` | `pin`, `expectedHash` | `AuthService` / `LockoutManager` | 不可（認証ドメイン固有のステートレス照合＋ロックアウト永続化） |

## 4. 集約と不変条件

### 集約: 認証・ロックアウト（`AuthService` / `LockoutManager`）

- 集約ルート: `AuthService`（`server/src/domains/auth/auth-service.ts`）
- 内部メンバー: `LockoutManager`, `SessionTokenStore`, `PasswordHasher`（`bcryptjs`）
- 不変条件（常に真でなければならない制約）:
  1. 平文 PIN およびトークンをログ・エラー応答・ステータス API へ露出しない。
  2. 現行 PIN 認証・V0.X 旧 PIN 照合・稼働中完全リセットの再検証はすべて単一の `verifyPinAgainstHash` を経由し、連続失敗カウンタと 10 回ロックアウト保護を一貫適用する。
  3. 有効な PIN 変更および完全リセット実行時は、発行済みの全セッショントークンを即時失効させる。PIN 変更時は `app` 層（`SettingsHandlers`）経由で `SessionServicePort.revokeAllSessionsForReauth()` と `PowerControllerPort.onPrimaryDisconnected()` を協調させ、接続中の全 WebSocket セッションを通常クローズ（`1000`）で切断する。
- 状態変更経路: `AuthService` の公開メソッド経由のみ。

### 集約: 設定・永続データリセット（`SettingsService` / `factory-reset`）

- 集約ルート: `SettingsService`（`server/src/domains/settings/settings-service.ts`）および純粋ドメイン手順 `detectLegacyData` / `wipeTesroidDataDirectory`（`server/src/domains/settings/factory-reset.ts`）
- 内部メンバー: `AtomicJsonStore`, `DataDirectoryPort`
- 不変条件（常に真でなければならない制約）:
  1. `settings.json` が存在する場合は `legacyDataDetected = false` とし、V2 稼働済み環境を誤ってレガシー扱いしない。
  2. `legacyDataDetected = true` の待機モードでは Chrome・エンコーダ・テレメトリを起動せず、`POST /api/setup` は HTTP `409` で拒否する。
  3. 完全削除の対象は `shared/src/types/session.ts` の `FACTORY_RESET_DATA_ENTRIES`（`config.json`, `browser-profile`, `settings.json`, `chrome-profile`, `lockout.json`, `telemetry`）に厳格限定し、`DATA_DIR` マウントポイント自体およびユーザーの任意ファイルは絶対に削除しない。
  4. `NodeDataDirectoryStore` は単一パスセグメント検証および `path.dirname` 照合によりパストラバーサルを構造的に拒否する。
  5. `userAgent` 設定はビルトイン 3 種（`default` / `windows` / `android`、読取専用）＋カスタム最大 20 件で管理し、カスタムプリセット削除または無効 ID 検出時は `reconcileUserAgentReferences` により `globalPresetId` を `default` へ、該当お気に入りの `userAgentPresetId` を `null`（グローバルに従う）へ自動修復する。旧 `settings.json`（`userAgent` 未定義）からの初回移行時のみ、既存の他お気に入りを保持したまま `id === "tver"`（UA 未指定）へ `"windows"` を補完し、`userAgent` 定義済みの設定では再付与しない。
- 状態変更経路: `SettingsService` / `SystemResetHandlers` 経由のみ。

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `LegacyDataStatus` | `legacyDataDetected`, `legacyPinRequired`, `legacyPinHash` | すべて `readonly`。起動時スナップショットとして不変 |
| `FACTORY_RESET_DATA_ENTRIES` | 固定 6 エントリ配列 | `shared/src/types/session.ts` の `as const` 単一正典 |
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

なし（すべて `docs/specs/01-auth-security.md` および `docs/specs/07-ui-hud-settings.md` で確定済み）。
