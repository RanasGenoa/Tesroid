# Plan 008: V2 正式公開（`main` 載せ替え）リリース準備計画

> 作成日: 2026-12-08 JST
> ベース断面: `restart/v2`（`ec23155` / Plan 007 完了後、`main` `d50db0b` から 294 コミット先行・Fast-Forward 可能）
> 対象: `shared/`・`server/`・`client/`・`docs/`・`docker/`・`scripts/`・`.github/`・GitHub リポジトリ運用
> 進行方針: **1 Phase = 1 セッション（独立 PR）** で進め、Phase 1〜3 の全チェックと実機検証 PASS 後に Phase 4（アーカイブ & `main` 載せ替え・`v2.0.0` 公開）を実施する。

---

## 1. 目的とスコープ

V2 クリーンリライト（`restart/v2`）を正式版 `v2.0.0` として `main` ブランチへ昇格・公開するにあたり、公開前の確認が手薄な 4 領域を網羅的に潰し切る。

1. **V0.X → V2 アップグレード安全性 & 任意リセット機能**（方針 B 採用）
   - V0.X 系からの直接アップデート時に旧データ残留（`/data/config.json`, `/data/browser-profile`）を検知し、ユーザー承認（旧 PIN 照合あり）のうえで非互換データを完全削除→コンテナ再起動→オンボードガイドへ誘導する。
   - 同一の完全リセット機構を流用し、通常稼働中の設定画面モーダル「一般・配信」タブからも任意に保存データを完全リセットしてオンボードガイドからやり直せるようにする。
2. **ドキュメント全面監査**
   - 利用開始までに必要なドキュメント（`README.md`, `docs/QUICKSTART.md`, `docs/DEPLOYMENT.md`, `docs/NETWORK.md`, `.env.example`）と、過去資材の記述が残留し得る全ドキュメント（`CONTRIBUTING.md`, `THIRD_PARTY_NOTICES.md`, `AGENTS.md`, `docs/*`）を現行コード基準で完全整合させる。
3. **セットアップ資材・Docker・CI の実動作検証**
   - `Dockerfile`（`INSTALL_CHROME=true` / `false` 両系）、`docker-compose*.yml`（全 4 種）、`scripts/install.sh`、`docker/entrypoint.sh`、`scripts/pc-proxy.mjs`、および GitHub Actions（`ci.yml`, `docker-publish.yml`）の動作確認。
4. **旧 `main` の安全なアーカイブと GitHub 上での `main` 載せ替え・`v2.0.0` 公開**
   - `force-push` を使わず、旧 `main`（`d50db0b`）をブランチ・タグ双方で保護した上で `restart/v2` を `main` へ統合し、`v2.0.0` タグ・GHCR `:latest`・GitHub Release を公開する。

---

## 2. Phase 構成と PR 分割

| Phase | ブランチ例 | 主な内容 | 完了ゲート |
| :--- | :--- | :--- | :--- |
| **Phase 1** | `feat/v2-legacy-reset-and-factory-reset` | V0.X 残留検知＋旧 PIN 照合＋完全リセット＆再起動、および「一般・配信」タブのリセットボタン（SDD 仕様追記 → TDD 実装 → 実機検証） | `npm run check` / `npm test` / `npm run build` + V0.8.0 `/data` 実機テスト PASS |
| **Phase 2** | `docs/v2-release-audit` | 利用開始ドキュメント・OSS 運用ドキュメント・過去資材残存の全面監査と修正、V0.X アップグレード案内追記 | リンク切れ・旧パス/旧変数残存ゼロ、README コマンド実機一致 |
| **Phase 3** | `chore/v2-setup-and-docker-verify` | `Dockerfile` 両系・Compose 全 4 種・`install.sh`・`entrypoint.sh`・CI ワークフローの実動作検証と不具合修正 | 全 Compose 構文 PASS、`INSTALL_CHROME=true/false` 起動 PASS、`install.sh --dry-run` PASS |
| **Phase 4** | Git / GitHub 運用作業 | 旧 `main` アーカイブ（ブランチ＋タグ）→ PR で `restart/v2` を `main` へ統合 → `v2.0.0` タグ発行（GHCR `:latest` 公開）→ GitHub Release 作成 → `homelab` 同期＆ブランチ整理 | GHCR `:2.0.0` / `:latest` 公開確認、GitHub Release 公開完了 |
| **Phase 5** | 公開後スモーク検証 | 公開済み `ghcr.io/ranasgenoa/tesroid:latest` でのクリーン起動〜オンボーディング〜配信 E2E 確認 | README 手順通りで初回起動〜視聴まで無エラー |

---

## 3. 各 Phase の詳細タスク

### Phase 1: V0.X 残留検知 & 永続データ完全リセット（Factory Reset）

#### 1.1 設計方針（共通メカニズムの DDD 統合）
- **V0.X 残留検知条件**:
  - `${DATA_DIR}/settings.json` が未存在（V2 未セットアップ）かつ、`${DATA_DIR}/config.json` または `${DATA_DIR}/browser-profile` が存在する場合に `legacyDataDetected = true` とする。
  - `config.json` に有効な bcrypt 形式の `pinHash`（`isSetupCompleted === true`）が含まれる場合は `legacyPinRequired = true` とし、V2 既存の `bcryptjs`（`server/src/domains/auth/crypto.ts`）と `LockoutStore` を流用して旧 PIN を照合する（`config.json` 破損・`pinHash` 未設定時は `legacyPinRequired = false` で明示確認のみ）。
- **残留検知時の待機モード**:
  - 起動時に `legacyDataDetected === true` の場合、Chrome・PulseAudio・FFmpeg エンコーダを起動せず、最小限の HTTP サーバー（`/api/status`、`/api/health`、`/api/system/reset-legacy`、静的クライアント配信）のみで起動する。これによりプロファイルへのファイルロックを回避し、安全に完全削除できる。
- **共通リセット対象（ホワイトリスト方式）**:
  - `DATA_DIR`（マウントポイント自体）は削除せず、Tesroid が管理する既知のエントリのみを完全削除する（誤マウント時の他データ巻き込み防止）：
    - `config.json`（V0.X 設定）
    - `browser-profile`（V0.X Chrome プロファイル）
    - `settings.json`（V2 設定）
    - `chrome-profile`（V2 Chrome プロファイル）
    - `lockout.json`（ロックアウト状態）
    - `telemetry`（テレメトリログディレクトリ）
- **削除後のコンテナ再起動とクライアント復帰**:
  - 通常稼働中のリセット（入り口②）では、削除前にアクティブな WS セッション切断・エンコーダ停止・ブラウザ停止を完了させてから削除する。
  - 削除完了後に HTTP `200 { ok: true, restarting: true }` をクライアントへ返却し、短い遅延（例: `200ms`）の後にサーバープロセスを終了する。
  - Docker の `restart: unless-stopped`（全 `docker-compose*.yml` 設定済み）によりコンテナが自動再起動する。クライアント側は「再起動待機中…」画面を表示しつつ `/api/status` をポーリングし、復帰を検知したら自動でオンボードガイド（`setup` 画面）へ遷移する（タイムアウト時は「手動でコンテナを再起動してください」の案内を表示）。

#### 1.2 SDD 仕様追記（実装前 — PR #229 完了）
- [x] `docs/specs/01-auth-security.md`（§2.4・AC-13〜15 追記、終了コード `0` 規約も本書へ一本化）
- [x] `docs/specs/07-ui-hud-settings.md`（§2.4〜2.5・AC-17〜18 追記）
- [x] `docs/domain/auth-settings.md`（フル DDD トラック向けドメイン設計書作成）

#### 1.3 TDD 実装タスク（PR #229 完了）
- [x] `shared/`: `/api/status` 型拡張・`SystemResetResponse`・`FACTORY_RESET_DATA_ENTRIES` SSOT 定義
- [x] `server/src/infra/data-dir.ts` & `server/src/domains/settings/factory-reset.ts` & `server/src/domains/auth/auth-service.ts`
- [x] `server/src/app/coordinator-reset-handlers.ts` & `server/src/interfaces/http/routes-auth-settings.ts`
- [x] `client/src/state/slice-system-reset.ts` & `client/src/ui/views/legacy-reset-view.ts` & `general-tab.ts` / `modals-view.ts`
- [x] 単体テスト・結合テスト・ガードレールテスト（48 ファイル / 427 テスト）全 PASS

#### 1.4 実機検証タスク（Round 2 完了 — GO）
- [x] T1/T2: V0.8.0 形式 `/data` 起動→軽量待機→誤 PIN 拒否→正旧 PIN 削除→自動再起動→オンボードガイド自動遷移
- [x] T3: `config.json` 破損・`browser-profile/` のみ残留の同意トグル初期化→自動再起動→オンボードガイド
- [x] T4: 通常稼働中「一般・配信」タブ完全リセット→誤 PIN 拒否→正 PIN 削除→自動再起動→オンボードガイド
- [x] T5/T6: API 認証/状態ガード境界および車載小窓 `773×553` 表示確認

---

### Phase 2: ドキュメント全面監査（利用開始導線 & 過去資材の残存除去）

#### 2.1 既に検出済みの修正必須箇所（完了）
- [x] `README.md`: `/data/browser-profile` → `/data/chrome-profile`、HUD 構成図・タブ名（「ブラウザ」）・V0.X 移行案内・`npm run check` 更新
- [x] `docs/DEPLOYMENT.md`: `/data/browser-profile` → `/data/chrome-profile`、V0.X アップグレード手順・UI 完全リセット案内追記
- [x] `THIRD_PARTY_NOTICES.md`: `Dockerfile` 実インストール一覧同期（`xdotool` 除去、`tzdata`/`tini`/`dbus-x11` 追記、`tsx` 除去・`@biomejs/biome` 追記、`client/src/ui/icons.ts` 修正）
- [x] `CONTRIBUTING.md`: 統合ブランチ記述を `main` 基準へ更新

#### 2.2 利用開始必須ドキュメントの全面チェック（完了）
- [x] `README.md` / `docs/QUICKSTART.md` / `docs/DEPLOYMENT.md` / `docs/NETWORK.md` / `.env.example` 整合確認・全 39 Markdown リンク切れゼロ確認

#### 2.3 開発・OSS 運用・過去資材ドキュメントの全面チェック（完了）
- [x] `AGENTS.md`, `.github/ISSUE_TEMPLATE/*`, `.github/PULL_REQUEST_TEMPLATE.md`, `docs/architecture.md`, `docs/OPTIMIZATION_KNOWLEDGE.md` の旧仕様残存スキャン完了
- [x] `PRIVATE_ENVIRONMENT.md` が `git ls-files` に未追跡であることを確認済み

---

### Phase 3: セットアップ資材・Docker・CI の実動作検証

#### 3.1 Dockerfile & エントリポイント検証
- [ ] `Dockerfile`（`INSTALL_CHROME=true`）: ローカルビルド → 起動 → `/api/health` 200 → 初回セットアップ〜配信確認
- [ ] `Dockerfile`（`INSTALL_CHROME=false`、GHCR 公開イメージ相当）:
  - ビルド成功確認（Chrome 非同梱）
  - 初回コンテナ起動時に `docker/entrypoint.sh` の `install_chrome_if_missing` が正常に Chrome Stable をダウンロード・検証・導入し、サーバーが起動することを確認
  - コンテナ再起動時に Chrome の二重ダウンロードが走らないことを確認
- [ ] `docker/entrypoint.sh`:
  - `TUNNEL_TOKEN` 空／設定時、不正な `PORT` / `ENCODER_MODE` 時のエラー終了、`GALLIUM_DRIVER=d3d12` の隔離挙動を確認

#### 3.2 Docker Compose & セットアップスクリプト検証
- [ ] 全 4 ファイルの構文・環境変数展開チェック:
  - `docker compose -f docker-compose.yml config`
  - `docker compose -f docker-compose.prebuilt.yml config`
  - `docker compose -f docker-compose.nvidia.yml config`
  - `docker compose -f docker-compose.windows.yml config`
- [ ] `scripts/install.sh`:
  - Linux 環境（TrueNAS または Docker コンテナ内）で `--dry-run` 実行し、生成される `.env`（権限 `0600`）と `docker-compose.yml`（VAAPI / NVIDIA / Software 各プロファイル）の妥当性を確認
  - 異常入力（不正ポート、不正 `TUNNEL_TOKEN`）の拒否挙動を確認
- [ ] `scripts/pc-proxy.mjs`: 起動・プロキシ動作確認

#### 3.3 CI / 公開ワークフロー最終チェック
- [ ] `.github/workflows/ci.yml` / `ai-review.yml`: `main` 昇格後も意図通りトリガーされるか確認
- [ ] `.github/workflows/docker-publish.yml`:
  - `main` push で `:main` が公開されること
  - `v2.0.0` タグ push で `:2.0.0`・`:2.0`・`:latest` が公開されること
- [ ] `package.json`（ルート・`shared`・`server`・`client`）のバージョンが `2.0.0` で統一されていることを確認

---

### Phase 4: Git / GitHub での旧 `main` アーカイブ & `main` 載せ替え

> 前提確認済み: `git merge-base main restart/v2` = `d50db0b`（`main` 先端と一致）。`restart/v2` は `main` の純粋な子孫であり、**`force-push` は不要**。

#### 4.1 旧 `main`（V0.8.0 系最終）の安全なアーカイブ
- [ ] ローカルで `main` を最新化し、最終コミット（`d50db0b`）にアーカイブブランチとタグを作成して `origin` へ push:
  ```bash
  git checkout main && git pull origin main
  git branch archive/v1-main main
  git tag -a v0.8-final -m "Archive final v0.8.x main before V2 release" main
  git push origin archive/v1-main v0.8-final
  ```
- [ ] GitHub Web UI（Settings → Branches / Rules）で、`main` のブランチ保護ルール（PR 必須・CI 必須・force-push 禁止）を確認

#### 4.2 `restart/v2` → `main` への統合
- [ ] GitHub 上で PR を作成（`base: main` ← `compare: restart/v2`）
- [ ] GitHub Actions の CI がすべて緑であることを確認
- [ ] **Create a merge commit**（または Fast-Forward）でマージ（※Squash は履歴が潰れるため使用しない）
- [ ] マージ直後に `docker-publish.yml` が発火し、`ghcr.io/ranasgenoa/tesroid:main` が正常にビルド・公開されることを確認

#### 4.3 `v2.0.0` タグ発行 & GitHub Release 公開
- [ ] ローカルで最新の `main` を pull し、`v2.0.0` タグを作成して push:
  ```bash
  git checkout main && git pull origin main
  git tag -a v2.0.0 -m "Tesroid v2.0.0 - Clean-slate V2 architecture release"
  git push origin v2.0.0
  ```
- [ ] `docker-publish.yml` の完了を待ち、GHCR に `:2.0.0`・`:2.0`・`:latest` が公開されたことを確認
- [ ] GitHub Releases で `v2.0.0` のリリースノートを公開（主な新機能・アーキテクチャ刷新・V0.8.0 からのアップグレード挙動と初期化フロー・アーカイブ先 `archive/v1-main` / `v0.8-final` の案内）

#### 4.4 副次リモート同期 & 不要ブランチ整理
- [ ] `homelab` リモートへ最新の `main`・`archive/v1-main`・全タグを push
- [ ] GitHub のデフォルトブランチが `main` であることを確認
- [ ] マージ済みの `restart/v2` および古い `feat/*`・`fix/*`・`docs/*`・`refactor/*` ブランチを整理

---

### Phase 5: 公開後の最終スモーク確認

- [ ] クリーン環境で `ghcr.io/ranasgenoa/tesroid:latest`（`docker-compose.prebuilt.yml`）を pull & 起動し、Chrome 自動導入→`/api/health` 200→オンボーディング→ログイン→映像/音声配信まで一通り確認
- [ ] V0.8.0 データ入りボリュームで `:latest` を起動し、残留検知→旧 PIN 承認→完全削除→再起動→オンボーディング再開まで最終確認
- [ ] TrueNAS 本番環境を `main`（`v2.0.0`）基準へ同期
