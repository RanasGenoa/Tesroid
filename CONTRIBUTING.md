# Tesroid コントリビューション & ブランチ・リリース運用ガイド

Tesroid プロジェクトへのご協力ありがとうございます！
本ドキュメントは、**複数人での開発・検証（テスラ実車検証を含む）を安全かつ迅速に進めるためのブランチ戦略、バージョニング規則、および開発運用ルール** を定めたガイドラインです。

> [!IMPORTANT]
> 実装に着手する前に、必ず **[AGENTS.md](AGENTS.md)**（開発・AI エージェント共通の絶対遵守ルールブック）と **[docs/specs/](docs/specs/)**（要件・設計の正典）をお読みください。機能追加・仕様変更は仕様書先行、不具合修正は原因分類（仕様違反 / 仕様漏れ）と根本解決が必須です。

---

## 1. バージョニング戦略 (Semantic Versioning)

Tesroid は **[Semantic Versioning 2.0.0 (SemVer)](https://semver.org/lang/ja/)** に準拠してリリース版を管理します。

形式: `vMAJOR.MINOR.PATCH`（例: `v2.0.0`）

| 種別 | インクリメント基準 | 変更の例 |
| :--- | :--- | :--- |
| **MAJOR** (破壊的変更) | 通信プロトコル仕様の非互換変更、必須環境・前提条件の破壊的刷新 | WebSocket バイナリ多重化フォーマットの変更、古いクライアントとの互換性切断 |
| **MINOR** (機能追加) | 後方互換性のある新機能の追加・拡張 | 新しい車載UI機能、設定項目の追加、新しいエンコードチューニング、HUD改善 |
| **PATCH** (バグ修正) | 後方互換性のあるバグ修正・安定性向上・ドキュメント改善 | パケットドロップ対策の修正、メモリリーク修正、typo修正、テスト追加 |

### リリースタグ付与時のバージョン同期手順
リリースタグの付与はオーナーの明示指示があるときのみ行います。タグを振る際は、タグと同じバージョンへリポジトリ内の自己申告バージョンを同期してからタグを付与します：

1. 最新の統合ブランチから `chore/sync-package-version-<MAJOR>.<MINOR>.<PATCH>` ブランチを作成し、ルート / shared / client / server の `package.json` と各 `package-lock.json` の `"version"` を同一値へ更新する PR を作成してマージする
2. マージ後の統合ブランチコミットへリリースタグ（lightweight）を付与して push する
3. GitHub Release ページを作成する（タイトル = タグ名、本文は既存様式: 概要 / 主な変更・新機能 / 検証環境）

### 車載実機検証用プレリリース (Release Candidate)
テスラ車載ブラウザでの実走検証や LTE 回線でのストレステストを行う場合、**プレリリースタグ** を使用します：
- 例: `v2.1.0-rc.1`, `v2.1.0-rc.2`
- 実車での動作検証（Dレンジ走行時描画、タッチ操作性、音ズレ有無）が確認された段階で、正式版 `v2.1.0` を発行します。

---

## 2. ブランチ戦略 (GitHub Flow + 保護ブランチ)

Tesroid では、迅速な反復開発と車載環境での安全な安定化を両立するため、**GitHub Flow をベースとしたトピックブランチ運用** を採用します。

```text
[ feature / bugfix branches ]
  feat/hud-volume-slider ──┐
  fix/packet-jitter ───────┼──> (Pull Request & レビュー) ──> [ 統合ブランチ ] (保護)
  test/model-y-screen ─────┘                                      │
                                                                  ▼
                                                      Tag: v2.1.0-rc.1 (実車検証)
                                                                  │
                                                                  ▼
                                                      Tag: v2.1.0 (正式リリース)
```

### ブランチの種別と命名規則

| ブランチ種別 | 命名プレフィックス | 説明・用途 |
| :--- | :--- | :--- |
| **統合ブランチ** | `main`（リリース後）/ `restart/v2`（V2 開発期） | **保護ブランチ**。常にテストが通り稼働可能な安定版。直接 push 禁止。 |
| **新機能開発** | `feat/<機能名>` | 新しい機能や画面の追加（例: `feat/pip-mode`, `feat/keyboard-input`） |
| **バグ修正** | `fix/<バグ概要>` | 不具合の修正（例: `fix/audio-desync`, `fix/canvas-resize`） |
| **検証・テスト** | `test/<検証対象>` | 車載環境テスト、自動テストスイート追加（例: `test/lte-packet-drop`） |
| **リファクタリング** | `refactor/<対象>` | 動作を変えないコード構造改善（例: `refactor/ws-protocol`） |
| **ドキュメント** | `docs/<内容>` | ドキュメントの加筆・修正（例: `docs/network-cloudflare`） |
| **雑務** | `chore/<内容>` | 依存更新・設定・点検など（例: `chore/final-v2-audit-polish`） |
| **リリースブランチ** | `release/v<バージョン>` | **保護ブランチ**。大規模リリース前の検証・安定化専用 |

> [!NOTE]
> 統合先はリポジトリの現行活性ブランチが正です。V2 開発期は `restart/v2`、リリース後は `main` となります。判断に迷う場合はオーナーに確認してください。

---

## 3. GitHub 保護ルール (Rulesets) と権限設計

招待されたコントリビューターが安全に自律作業できるよう、GitHub 上で **Rulesets（保護ルール）** が有効化されています。

### コントリビューターができること（許可事項）
- 任意のトピックブランチ（`feat/*`, `fix/*`, `test/*` 等）の作成、コミット、プッシュ
- Issue（課題・要望・バグ報告）の作成とディスカッション
- 統合ブランチへ向けた Pull Request（PR）の作成

### 保護されていること（禁止・制限事項）
1. **`main` / `restart/*` / `release/*` ブランチへの直接 push の禁止**:
   - 保護ブランチへの `git push` は GitHub 側で拒否されます。変更は必ず Pull Request を経由してください。
   - 保護ブランチの削除や Force Push（`--force`）は禁止されています。
2. **リリースタグ（`v*`）の勝手な作成・変更・削除の禁止**:
   - `v*` 形式のタグ作成・更新・削除はリポジトリ管理者（オーナー）のみに制限されています。
3. **PR のマージはオーナーが行う**:
   - コントリビューター（および AI エージェント）はマージ完了まで行わず、CI・レビューが揃った段階でオーナーに報告して判断を仰ぎます。

### 外部（Fork）PR の CI 承認ポリシーとメンテナ運用

GitHub のセキュリティ保護により、**Fork リポジトリからの `pull_request` トリガー ワークフロー（CI）** は、リポジトリの承認ポリシーに応じて初回実行が **`action_required`（「Approve and run」承認待ち）** として停止することがあります。GitHub の仕様上、Fork PR の完全な無条件自動実行はできず、承認対象は 3 段階（厳しい → 緩い: `all_external_contributors` / `first_time_contributors` / `first_time_contributors_new_to_github`）から選択します。

- **本リポジトリの承認ポリシー**: `first_time_contributors_new_to_github`（最も緩い段階）。GitHub 公式定義では、承認待ちとなるのは「GitHub アカウントが新規で、かつ本リポジトリへ一度もコミットまたは Pull Request をマージしたことがないユーザー」のみです。既存アカウントの外部コントリビューターは初回 PR から CI が自動実行され、一度でもコミット・Pull Request がマージされたコントリビューターは以後承認が不要になります。
- **ポリシーの確認・変更**（メンテナ/オーナーのみ、Web UI は `Settings > Actions > General > Fork pull request workflows from outside collaborators`）:

```bash
# 現在値の確認
gh api repos/RanasGenoa/Tesroid/actions/permissions/fork-pr-contributor-approval

# 変更（緩い → 厳しい順: first_time_contributors_new_to_github / first_time_contributors / all_external_contributors）
gh api --method PUT repos/RanasGenoa/Tesroid/actions/permissions/fork-pr-contributor-approval \
  -f approval_policy=first_time_contributors_new_to_github
```

- **`action_required` になった際のメンテナ確認手順**:
  1. PR 差分に `.github/workflows/` の改変が含まれるか確認します（含まれる場合は、ワークフロー内容にシークレット漏洩・self-hosted ランナーでの任意コード実行等のリスクがないか先に精査します）。
  2. 問題がなければ PR の Checks タブで **「Approve and run」** を押下します。
  3. `gh pr checks <PR番号> --repo RanasGenoa/Tesroid` で CI の開始・完了を確認します。
- **セキュリティ境界の設計方針（固定）**: `ci.yml` は `pull_request` トリガー（GitHub ホスト型サンドボックス）を維持し、シークレット不使用・`permissions: contents: read` を明示宣言したまま変更しません。Fork のコードがベースリポジトリの権限・シークレットで実行される `pull_request_target` 上での CI 実行は、任意コード実行リスク（pwn request）のため採用しません。`ai-review.yml` の `pull_request_target` はベースブランチのコードのみチェックアウトし PR 差分をテキストとして扱うため、Fork のコードを実行しない設計です。

---

## 4. 開発・コントリビュートの手順 (ワークフロー)

### ステップ 1: トピックブランチの作成
必ず最新の統合ブランチからブランチを派生させます（V2 開発期は `restart/v2`）：

```bash
git checkout restart/v2
git pull origin restart/v2
git checkout -b feat/your-feature-name
```

### ステップ 2: ローカル開発と検証
コード変更後は、**必ず以下の品質ゲートがすべて成功すること** を確認してください（コミット・PR 作成前必須）：

```bash
# Biome リント・フォーマット & TypeScript 厳格型チェック
npm run check

# 全テストスイートの実行 (shared / client / server, Vitest)
npm test

# shared / client / server のプロダクションビルド検証
npm run build
```

> [!NOTE]
> `npm test` には層間 import・禁止 API・車載 DOM 制約・コンテナ規約を自動検査するガードレールテスト（`test/guardrails/`）が含まれます。`vi.mock` / `vi.spyOn` による内部実装モックは禁止です（許容されるのは外部 OS/I/O 境界の Port Fake と `Clock` のみ）。

### ステップ 3: コミットメッセージ規約 (Conventional Commits)
コミットメッセージは変更内容が把握しやすいよう、プレフィックスを付けて記述してください：

- `feat: <新機能の概要>`
- `fix: <バグ修正の概要>`
- `refactor: <リファクタリングの概要>`
- `test: <テストの追加・修正>`
- `docs: <ドキュメントの更新>`
- `chore: <依存関係の更新や雑務>`

変更の背景・経緯はコミットメッセージおよび PR 本文に記録し、コードコメントに残さないでください（AGENTS.md §3.2）。

### ステップ 4: Pull Request の作成
ブランチを GitHub へプッシュし、統合ブランチを明示して Pull Request を作成します：

```bash
git push -u origin feat/your-feature-name
gh pr create --base restart/v2 --head feat/your-feature-name
```

> [!CAUTION]
> `gh pr create` は **必ず `--base` で統合先を明示** してください。省略すると GitHub 既定の `main` を向くため、V2 開発期には誤った統合先になります。

#### Pull Request 作成時の確認項目
- [ ] 変更内容の概要と目的が記載されているか
- [ ] 対応する仕様書の AC とテストファイルの対応表を本文に記載した（振る舞いを変更する変更の場合）
- [ ] `npm run check`（リント・フォーマット・型チェック）がエラーなく通っているか
- [ ] `npm test` がエラーなく通っているか
- [ ] `npm run build` が警告・エラーなく完了するか
- [ ] 車載環境（`<video>` タグの不使用、Canvas2D描画の維持、完全タッチオンリー）の制約を遵守しているか
- [ ] 機密情報（パスワード、特定環境IP、個人トークン、ホスト固有パス）が含まれていないか

### ステップ 5: レビュー & マージ
- PR には CI（`Build & Test Verification`）と AI レビュー（`Code Review (Antigravity)`）が自動実行されます。AI レビューは `CHANGES_REQUESTED`（ブロッカー指摘 Critical / High）のみ対応必須とし、`LGTM` 時の任意参考メモの自動修正反復は行いません。
- 最終的なマージはオーナーまたはレビュアーが実施します（マージ方式はオーナーの判断）。コントリビューターはマージ完了まで行いません。
- マージ完了後、作業ブランチは削除します。

---

## 5. テスラ車載環境特有の検証チェックリスト (実車テスト時)

テスラ車載ブラウザ特有の挙動を確認する際は、以下のチェックを実施してください：

1. **Anti-Blackout (Dレンジ走行テスト)**:
   - ギアを D（ドライブ）に入れた走行時、画面が黒く停止せず動画・描画が継続すること（`<video>` タグが使われていないこと）。
2. **タッチ・スクロール追従性**:
   - サムネイル一覧やリストを指でフリックした際、画像のドラッグやテキスト選択が暴発せず、滑らかな慣性スクロールになること（CDP `Input.dispatchTouchEvent` の動作）。
3. **低遅延音声・音ズレ (A/V Sync)**:
   - 長時間再生時に映像と音声の同期が崩れたり、音が途切れないこと。
4. **省電力復帰 (`SIGSTOP` / `SIGCONT`)**:
   - 車両を離れてスリープした後、再乗車時のアクセスで即座に画面が復帰すること。
5. **完全タッチオンリー**:
   - `Escape` キー・キーボードショートカット・`hover` 専用 UI・右クリック・マウスドラッグに依存しないこと（文字入力は HUD 仮想キーボード経由の CDP 注入のみ）。