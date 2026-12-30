# Plan 010: 選択式 WebRTC トランスポート基盤（`release/v2.4.0`）

> 関連: [docs/domain/transport.md](../domain/transport.md), [docs/specs/03-streaming-transport.md](../specs/03-streaming-transport.md), [docs/specs/09-deploy-infra.md](../specs/09-deploy-infra.md), [docs/architecture.md](../architecture.md)

---

## 1. 目的と背景

Tesroid は **「外部サービスゼロの 100% セルフホスト（WebSocket / TCP 443 完結）」** と **「Linux / Windows / NAS GUI の幅広い環境対応」** を標準として維持しつつ、将来的に **「ポート開放不要・自宅グローバル IP 非公開・CDN 規約回避・未承認端末の自宅到達前遮断」** を望む利用者がオプトインで **WebRTC DataChannel** を選択できる構造を整える。

既存の Tesroid v2 は `SessionTransportPort` / `WsTransportPort` の境界がすでに分離されているため、コア（エンコーダ・2 層バッファリング・`BUFFER_HOLD`・A/V 同期・UI・デバイス認証）を一切二重化せず、トランスポート層のみを疎結合に拡張する。

---

## 2. 守るべき不変条件（Non-Negotiables）

1. **WebSocket 既定維持**: `TRANSPORT_MODE=ws`（既定）の挙動・起動コスト・外部依存ゼロを一切変えない。
2. **コア非汚染**: `server/src/domains/*`・`client/src/media`・`client/src/ui` に WebRTC 固有の条件分岐を持ち込まない。
3. **二重保守の回避**: 認証・設定・デバイス管理の正典は自宅サーバーに一元化し、外部クラウド連携（Phase 3）でも REST API を二重実装せず `app.inject()` 経由の薄い RPC 転送で共有する。
4. **クロスプラットフォーム互換**: Windows（Docker Desktop）・NAS GUI・Linux で同一コンテナイメージがビルド／稼働できることを優先し、Phase 2 では Pure TypeScript 実装（`werift`）を `WebRtcPeerPort` 配下に採用する。
5. **単一遷移関数 & DoS 防御**: シグナリング状態遷移は `transitionSignalingState` に集約し、DataChannel 受信再構成（8 MiB・同時 8 件）および `POST /api/webrtc/signal`（SDP 64 KiB・同時 Peer 8・15 秒開通タイムアウト・終了時解放）の上限を厳格に強制する。
6. **完全 BYO 原則 & 未承認端末への SDP 非返却**: プロジェクト公式の共有リレー／共有 TURN サーバーは一切運営・提供しない。`deviceGate` 有効時は未承認端末へ Answer SDP（ICE candidate）を返さず即 `401` で遮断し、承認済み端末へは `iceTransportPolicy: "all"`（P2P 優先・必要時 BYO-TURN フォールバック）で接続する。

---

## 3. 非ゴール（本計画のコアに含めないもの）

- WebSocket トランスポートの廃止・非推奨化
- 特定クラウド専用の認証/管理画面の二重実装
- 公式共有リレー／共有 TURN サーバーの運営・同梱
- Linux 専用自動インストーラのコア組み込み

---

## 4. フェーズ計画

| フェーズ | 到達点 | 主な成果物 |
| :--- | :--- | :--- |
| **Phase 0（完了）** | フル DDD 設計・仕様書・計画合意 | `docs/domain/transport.md`, `docs/plans/010-selectable-webrtc-transport.md`, `docs/specs/03`（§2.7, AC-32〜35）, `docs/specs/09`（AC-09）, `docs/architecture.md` |
| **Phase 1（完了）** | 純粋コーデック・FSM・アダプタ境界・インメモリ結合検証 | `shared/src/transport/`（16 KiB 分割/再構成・クローズ封筒・`transitionSignalingState`）, `server/src/infra/env.ts`（`TRANSPORT_MODE` / `WEBRTC_*`）, `server/src/interfaces/transport/webrtc-data-channel-adapter.ts`, `client/src/transport/webrtc-client-adapter.ts`, 単体・結合テスト（既存ドメイン無変更で 256 KiB 映像・`4009`/`1008` 伝搬・バックプレッシャー検証） |
| **Phase 2（完了: PR #286〜#289）** | 同一オリジン実ブラウザ WebRTC 疎通 & 負荷 Go/No-Go 検証 | **PR #286**: 仕様・ドメイン更新（仕様 01 AC-33〜34・仕様 03 AC-36〜38・仕様 09・`domain/transport.md`）<br>**PR #287**: `werift@0.29.4` 隔離アダプタ（`werift-peer-adapter.ts`）、`WebRtcPeerRegistry`、`POST /api/webrtc/signal`（Vanilla ICE 1 往復・`AuthRateLimiter`・`deviceGate`・2 鍵 Cookie 引き継ぎ・`4401` 切断）、`GET /api/status` `transportMode`、結合テスト<br>**PR #288 / #289**: クライアント `RTCPeerConnection`・`SelectableClientTransport`（`both` 時は既定 WS ＋ `?transport=webrtc` 切替）、同期例外ガード修正、TrueNAS 一時コンテナ実 Chrome E2E・2.0 Mbps / 60 fps 負荷計測 Go 判定 |
| **Phase 3（完了: PR #290・PR #294・PR #295）** | ポート開放不要・自宅 IP 非公開モード（オプトイン・完全 BYO） | **PR #290**: 仕様・ドメイン更新（仕様 01 AC-35〜36・仕様 03 §2.7 / AC-39〜41・仕様 09 §2.4 / AC-10・`domain/transport.md`・本計画書）<br>**PR #294**: `shared/src/transport/relay-rpc.ts`（純粋 RPC 封筒検証＋単一純粋再接続 FSM）、`server/src/infra/env.ts`（`WEBRTC_RELAY_TOKEN`）、`server/src/interfaces/transport/webrtc-relay-client.ts`（外向き WS クライアント＋`app.inject()` ブリッジ＋`onClose` 解放）、インメモリ模擬リレーによる AC-39〜41 / AC-35〜36 / AC-10 結合テスト<br>**PR #295**: 薄い任意 BYO リレーテンプレート（`deploy/relay-worker/`、Cloudflare Workers + Durable Objects 向け参考実装・コア SDK 依存ゼロ）、`.env.example` および `docs/NETWORK.md` 導入ガイド |

---

## 5. Phase 1 の検証基準（達成済み）

- 仕様 03 AC-32〜AC-35 および仕様 09 AC-09 に対応する `1 AC = 1 describe` のテストがすべて PASS すること。
- `npm run check`（Biome + `tsc --noEmit`）・`npm test`（`test/guardrails/invariants.test.ts` 含む）・`npm run build` がすべて PASS すること。
- `server/src/domains/*` および `client/src/media` / `client/src/ui` への差分がゼロであること。

---

## 6. Phase 2 の検証基準・負荷 Go/No-Go 基準（達成済み）

- **仕様 AC 網羅 & 品質ゲート**: 仕様 01 AC-33〜AC-34 および仕様 03 AC-36〜AC-38 に対応する `1 AC = 1 describe` テスト、および `npm run check` / `npm test`（72 ファイル・540 テスト）/ `npm run build` が全 PASS（PR #286〜#289 マージ済み）。`server/src/domains/*`・`client/src/media`・`client/src/ui` への差分ゼロを維持。
- **実ブラウザ E2E（TrueNAS 一時コンテナ）**: ライブデータ非接触の一時コンテナ上で `TRANSPORT_MODE=both` 起動し、実 Chrome による `?transport=webrtc` 疎通を確認済み。
- **負荷計測 Go/No-Go 結果（実 `werift` DTLS/SCTP DataChannel・2.0 Mbps / 60 fps + 50 pps 連続実測）**:
  - 送受信: 映像 600/600 フレーム・音声 500/500 フレーム、ドロップ 0・不正フレーム 0・実効スループット `2.08 Mbps`。
  - CPU / メモリ / 遅延: 2 Peer 単一プロセス 19.9%（サーバー相当 **~9.9%**）、RSS `45.8 → 52.5 MB`（`+6.7 MB`）、Heap `13.3 → 19.3 MB`、p50 遅延 `29.8 ms` → **Go 判定**（`werift-peer-adapter.ts` 継続採用）。

---

## 7. Phase 3 の検証基準（達成済み）

- **仕様 AC 網羅**: 仕様 01 AC-35〜AC-36・仕様 03 AC-39〜AC-41・仕様 09 AC-10 に対応する `1 AC = 1 describe` テスト（インメモリ模擬リレー使用・実クラウド依存ゼロ）が全 PASS（PR #294 マージ済み）。
- **品質ゲート & 非汚染**: `npm run check` / `npm test`（75 ファイル・548 テスト）/ `npm run build` が全 PASS し、`server/src/domains/*`・`client/src/media`・`client/src/ui` への差分ゼロを維持。
- **完全 BYO & 既定 `ws` 不変**: Tesroid コアに特定クラウド SDK 依存を追加せず、任意テンプレートを `deploy/relay-worker/` へ分離。`TRANSPORT_MODE=ws`（既定）および URL / トークン片方欠落時は fail-closed で外向き接続を開始しない。
