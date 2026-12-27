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
5. **単一遷移関数 & DoS 防御**: シグナリング状態遷移は `transitionSignalingState` に集約し、DataChannel 受信再構成はサイズ・同時滞留上限を厳格に強制する。

---

## 3. 非ゴール（本計画のコアに含めないもの）

- WebSocket トランスポートの廃止・非推奨化
- 特定クラウド専用の認証/管理画面の二重実装
- Linux 専用自動インストーラのコア組み込み

---

## 4. フェーズ計画

| フェーズ | 到達点 | 主な成果物 |
| :--- | :--- | :--- |
| **Phase 0（本 PR）** | フル DDD 設計・仕様書・計画合意 | `docs/domain/transport.md`, `docs/plans/010-selectable-webrtc-transport.md`, `docs/specs/03`（§2.7, AC-32〜35）, `docs/specs/09`（AC-08）, `docs/architecture.md` |
| **Phase 1（初期コミット版）** | 純粋コーデック・FSM・アダプタ境界・インメモリ結合検証 | `shared/src/transport/`（16 KiB 分割/再構成・クローズ封筒・`transitionSignalingState`）, `server/src/infra/env.ts`（`TRANSPORT_MODE` / `WEBRTC_*`）, `server/src/interfaces/transport/webrtc-data-channel-adapter.ts`, `client/src/transport/webrtc-client-adapter.ts`, 単体・結合テスト（既存ドメイン無変更で 256 KiB 映像・`4009`/`1008` 伝搬・バックプレッシャー検証） |
| **Phase 2（実 WebRTC 疎通）** | 同一オリジン実ブラウザ WebRTC 疎通 | `werift` ベース `WebRtcPeerPort` 実装、クライアント `RTCPeerConnection` アダプタ、同一オリジン HTTPS シグナリング（`/api/webrtc/signal`）、実ブラウザ＋実サーバー E2E 検証・負荷計測（v2.3.0 セキュリティ同等性: `deviceGate`・`AuthRateLimiter`・`POST /api/auth/verify-device`・WS `DEVICE` / `SECONDARY_DEVICE`・`4401 DEVICE_REVOKED` 即時切断を維持） |
| **Phase 3（外部リレー連携）** | ポート開放不要・自宅 IP 非公開モード（オプトイン） | 外向きシグナリング接続（`WEBRTC_SIGNALING_URL`）、`WEBRTC_ICE_SERVERS`（TURN）、Fastify `app.inject()` RPC 転送、薄い任意アドオンテンプレート（Windows/NAS も環境変数設定のみで利用可能。v2.3.0 の認証・デバイスゲート・レート制限・`4401` 失効を同一経路で維持） |

---

## 5. Phase 1 の検証基準

- 仕様 03 AC-32〜AC-35 および仕様 09 AC-08 に対応する `1 AC = 1 describe` のテストがすべて PASS すること。
- `npm run check`（Biome + `tsc --noEmit`）・`npm test`（`test/guardrails/invariants.test.ts` 含む）・`npm run build` がすべて PASS すること。
- `server/src/domains/*` および `client/src/media` / `client/src/ui` への差分がゼロであること。
