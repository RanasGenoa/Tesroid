import fs from "node:fs";
import path from "node:path";
import type { HealthResponse } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { clientDir, createHarness } from "./helpers/ui-harness.js";

describe("client/ui & client/state (Spec 01, 02, 07)", () => {
  it("Spec 07 AC-01: places HUD bar above stream viewport with centered layout, excludes legacy buttons/language selector, and contains zero <video> or localStorage references", async () => {
    const indexHtml = fs.readFileSync(path.join(clientDir, "index.html"), "utf8");
    const headerIdx = indexHtml.indexOf('<header id="hud-root"');
    const viewportIdx = indexHtml.indexOf('<main id="viewport-root"');
    const canvasIdx = indexHtml.indexOf('<canvas id="stream-canvas"');
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(headerIdx).toBeLessThan(viewportIdx);
    expect(viewportIdx).toBeLessThan(canvasIdx);
    expect(indexHtml).not.toMatch(/<video\b/i);
    expect(indexHtml).not.toMatch(/\blocalStorage\b/);

    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    expect(h.hudRoot.querySelector('[data-testid="hud-bar-inner"]')).not.toBeNull();
    expect(h.hudRoot.querySelector('[data-action="open-power"]')).not.toBeNull();
    expect(h.hudRoot.querySelector('[data-action="stream-reset"]')).not.toBeNull();
    expect(h.hudRoot.querySelector('[data-action="cycle-fps"]')).not.toBeNull();
    expect(h.hudRoot.querySelector('[data-action="cycle-bitrate"]')).not.toBeNull();
    expect(h.hudRoot.querySelector('[data-action="toggle-keyboard"]')).not.toBeNull();
    expect(h.hudRoot.querySelector('[data-action="toggle-favorites"]')).not.toBeNull();
    expect(h.hudRoot.querySelector('[data-action="open-settings"]')).not.toBeNull();

    // Excluded legacy HUD buttons
    const hudText = h.hudRoot.textContent;
    expect(hudText).not.toContain("更新");
    expect(hudText).not.toContain("全画面");
    expect(hudText).not.toContain("フィット");
    expect(hudText).not.toContain("ミュート");
    expect(hudText).not.toContain("HUD非表示");

    // Settings modal excludes language selector, timezone, and legacy buttons
    h.store.openSettingsWithAuthCheck();
    h.store.openModal({ kind: "settings", activeTab: "general" });
    const settingsHtml = h.settingsModalRoot.innerHTML;
    expect(settingsHtml).not.toContain("言語");
    expect(settingsHtml).not.toContain("タイムゾーン");
    expect(settingsHtml).not.toContain("音声テスト");
    expect(settingsHtml).not.toContain("ログダウンロード");
    expect(settingsHtml).not.toContain("再エンコード");
    expect(settingsHtml).not.toContain("autoSleepMinutes");

    h.dispose();
  });
  it("Spec 07 AC-02: toggles keyboard and favorites drawers mutually exclusively, shows YouTube search bar only for strict youtube.com/youtu.be hosts, enforces 1,000 ms LIVE reset debounce, cycles 0.25M..2.0M bitrates, auto-dims at 4,000 ms, and resets stale RTT at 5,000 ms", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    // Mutually exclusive drawers & synchronous focus with user-select: text
    h.hudRoot.querySelector('[data-action="toggle-keyboard"]')?.click();
    expect(h.store.getState().hud.drawer).toBe("keyboard");
    const kbInput = h.hudRoot.querySelector('[data-testid="virtual-keyboard-input"]');
    expect(kbInput).not.toBeNull();
    expect(kbInput?.style.userSelect).toBe("text");
    expect(h.doc.activeElement).toBe(kbInput);

    h.hudRoot.querySelector('[data-action="toggle-favorites"]')?.click();
    expect(h.store.getState().hud.drawer).toBe("favorites");
    expect(h.hudRoot.querySelector('[data-testid="drawer-keyboard"]')).toBeNull();
    expect(h.hudRoot.querySelector('[data-testid="drawer-favorites"]')).not.toBeNull();

    // Auto-dim: stays bright while drawer open, dims 4,000 ms after closing drawer
    h.clock.advanceBy(10_000);
    expect(h.store.getState().hud.dimmed).toBe(false);
    h.store.closeDrawer();
    h.clock.advanceBy(3_999);
    expect(h.store.getState().hud.dimmed).toBe(false);
    h.clock.advanceBy(1);
    expect(h.store.getState().hud.dimmed).toBe(true);
    h.store.recordHudActivity();
    expect(h.store.getState().hud.dimmed).toBe(false);

    // Strict YouTube host gating
    h.transport.triggerControl({
      type: "PAGE_INFO",
      url: "https://www.youtube.com/watch?v=abc",
      title: "YT",
    });
    expect(h.hudRoot.querySelector('[data-testid="hud-youtube-search"]')).not.toBeNull();
    h.transport.triggerControl({
      type: "PAGE_INFO",
      url: "https://youtu.be/xyz",
      title: "YT short",
    });
    expect(h.hudRoot.querySelector('[data-testid="hud-youtube-search"]')).not.toBeNull();
    h.transport.triggerControl({
      type: "PAGE_INFO",
      url: "https://youtube.com.evil.example/watch?v=1",
      title: "Spoof",
    });
    expect(h.hudRoot.querySelector('[data-testid="hud-youtube-search"]')).toBeNull();

    // LIVE reset 1,000 ms debounce
    await h.store.requestStreamReset();
    await h.store.requestStreamReset();
    expect(h.rest.calls.filter((c) => c === "POST /api/stream/reset")).toHaveLength(1);
    h.clock.advanceBy(1_000);
    await h.store.requestStreamReset();
    expect(h.rest.calls.filter((c) => c === "POST /api/stream/reset")).toHaveLength(2);

    // Non-primary roles (SECONDARY_STREAMING and SECONDARY_STANDBY) cannot trigger resetStream
    h.store.dispatch({ type: "SET_ROLE", role: "SECONDARY_STREAMING" });
    h.clock.advanceBy(1_500);
    await h.store.requestStreamReset();
    expect(h.rest.calls.filter((c) => c === "POST /api/stream/reset")).toHaveLength(2);
    h.store.dispatch({ type: "SET_ROLE", role: "SECONDARY_STANDBY" });
    await h.store.requestStreamReset();
    expect(h.rest.calls.filter((c) => c === "POST /api/stream/reset")).toHaveLength(2);
    h.store.dispatch({ type: "SET_ROLE", role: "PRIMARY" });

    // Bitrate cycle 0.25M..2.0M with 300 ms debounce
    await h.store.saveSettings({ stream: { videoBitrate: 250_000 } });
    const expectedBitrates = [500_000, 750_000, 1_000_000, 1_500_000, 2_000_000, 250_000];
    for (const expected of expectedBitrates) {
      await h.store.cycleBitrate();
      h.clock.advanceBy(300);
      await Promise.resolve();
      expect(h.store.getState().settings?.stream.videoBitrate).toBe(expected);
    }

    // RTT freshness resets after 5,000 ms without PONG
    h.transport.triggerControl({
      type: "PONG",
      clientTimestampMs: h.clock.nowMs() - 25,
      serverTimestampMs: h.clock.nowMs(),
      latestMediaPtsUs: 0,
      mode: "LIVE",
      serverRemainingBufferMs: 0,
      primaryRenderedPts: null,
      primaryFeedbackAgeMs: null,
      primaryTargetBufferMs: 10_000,
      primaryMode: "LIVE",
    });
    expect(h.store.getState().hud.rttMs).toBe(25);
    h.clock.advanceBy(6_000);
    expect(h.store.getState().hud.rttMs).toBeNull();
    expect(h.hudRoot.querySelector('[data-testid="hud-rtt-text"]')?.textContent).toBe("接続中");

    h.dispose();
  });
});
describe("仕様 07 AC-07A 操作フィードバック（トースト・ドロワー・タッチ）", () => {
  it("仕様 07 AC-07A: styles.css に下部中央トースト・ドロワーブラー・タッチフィードバックが含まれる", () => {
    const css = fs.readFileSync(path.join(clientDir, "src/ui/styles.css"), "utf8");
    expect(css).toContain(".toast-host");
    expect(css).toContain("@keyframes toast-in");
    expect(css).toContain("backdrop-filter: blur(8px)");
    expect(css).toContain(".btn:active");
  });
});
describe("仕様 07 AC-07B オーバーレイ稼働状態バッジとポーリング保守", () => {
  it("仕様 07 AC-07B: styles.css にオーバーレイスピナーが含まれる", () => {
    const css = fs.readFileSync(path.join(clientDir, "src/ui/styles.css"), "utf8");
    expect(css).toContain(".spinner");
  });

  it("仕様 07 AC-07B: 起動中オーバーレイにスピナーと Browser/配信の稼働状態バッジを表示し、ヘルス API 実データで追従更新する", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.dispatch({ type: "SET_POWER_STATE", powerState: "STARTING" });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.overlayRoot.querySelector('[data-testid="overlay-spinner"]')).not.toBeNull();
    expect(
      h.overlayRoot.querySelector('[data-testid="overlay-badge-browser"]')?.textContent,
    ).toContain("稼働中");
    expect(
      h.overlayRoot.querySelector('[data-testid="overlay-badge-encoder"]')?.textContent,
    ).toContain("送信中");

    // 2 秒周期のヘルスポーリングで実データが変わればバッジも追従する。
    expect(h.rest.healthResult.ok).toBe(true);
    const base = (h.rest.healthResult.ok ? h.rest.healthResult.data : null) as HealthResponse;
    h.rest.healthResult = {
      ok: true,
      status: 200,
      data: {
        ...base,
        powerState: "STOPPED",
        encoder: { ...base.encoder, running: false },
      },
    };
    h.clock.advanceBy(2_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(
      h.overlayRoot.querySelector('[data-testid="overlay-badge-browser"]')?.textContent,
    ).toContain("停止中");
    expect(
      h.overlayRoot.querySelector('[data-testid="overlay-badge-encoder"]')?.textContent,
    ).toContain("待機中");

    h.dispose();
  });

  it("仕様 07 AC-07B: スリープ中オーバーレイにもスピナーと稼働状態バッジを表示する", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.dispatch({ type: "SET_POWER_STATE", powerState: "SLEEP_PAUSED" });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.overlayRoot.querySelector('[data-testid="overlay-sleep-paused"]')).not.toBeNull();
    expect(h.overlayRoot.querySelector('[data-testid="overlay-spinner"]')).not.toBeNull();
    expect(
      h.overlayRoot.querySelector('[data-testid="overlay-badge-browser"]')?.textContent,
    ).toContain("Browser:");
    expect(
      h.overlayRoot.querySelector('[data-testid="overlay-badge-encoder"]')?.textContent,
    ).toContain("配信:");

    h.dispose();
  });

  it("仕様 07 AC-07B 付則: ヘルス応答待ち中のオーバーレイ状態遷移でヘルスポーリングが二重起動しない", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    let healthCalls = 0;
    const baseGetHealth = h.rest.getHealth.bind(h.rest);
    h.rest.getHealth = async () => {
      healthCalls += 1;
      return baseGetHealth();
    };
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
    };

    h.store.dispatch({ type: "SET_POWER_STATE", powerState: "STARTING" });
    await flush();

    // タイマー発火で fetch 応答待ちの間に STOPPED へ遷移（オーバーレイ表示状態は維持されたまま再同期される）。
    h.clock.advanceBy(2_000);
    h.store.dispatch({ type: "SET_POWER_STATE", powerState: "STOPPED" });
    await flush();

    const before = healthCalls;
    h.clock.advanceBy(2_000);
    await flush();
    expect(healthCalls - before).toBe(1);

    h.dispose();
  });

  it("仕様 07 AC-07B 付則: dispose 後に届くヘルス応答はポーリングを再生起動せず、滞留タイマーを残さない", async () => {
    const h = createHarness();
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
    };
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.store.dispatch({ type: "SET_POWER_STATE", powerState: "STOPPED" });
    await flush();

    // タイマー発火で fetch 応答待ちの状態のまま dispose する。
    h.clock.advanceBy(2_000);
    h.store.dispose();
    const afterDispose = h.clock.pendingTimerCount();
    await flush();
    expect(h.clock.pendingTimerCount()).toBe(afterDispose);

    h.dispose();
  });
});
describe("仕様 07 AC-07C HUD 減光と等幅数字", () => {
  it("仕様 07 AC-07C: styles.css に減光 opacity 0.72 と monospace 等幅数字が含まれる", () => {
    const css = fs.readFileSync(path.join(clientDir, "src/ui/styles.css"), "utf8");
    expect(css).toContain(".hud-bar--dimmed {\n  opacity: 0.72;");
    expect(css).toContain("font-variant-numeric: tabular-nums");
  });
});

describe("仕様 04 AC-17 RTT サンプルのマスタークロックへの供給", () => {
  it("仕様 04 AC-17: PONG 受信で raw RTT がメトリクスだけでなく再生コントローラ（MasterSyncClock）にも供給される", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    h.transport.triggerControl({
      type: "PONG",
      clientTimestampMs: h.clock.nowMs() - 40,
      serverTimestampMs: h.clock.nowMs(),
      latestMediaPtsUs: 0,
      mode: "LIVE",
      serverRemainingBufferMs: 0,
      primaryRenderedPts: null,
      primaryFeedbackAgeMs: null,
      primaryTargetBufferMs: 10_000,
      primaryMode: "LIVE",
    });
    expect(h.playback.rttSamples).toEqual([40]);
  });
});

describe("仕様 04 AC-18 トランスポート再接続検知の結線", () => {
  it("仕様 04 AC-18: 再生稼働中の WS再接続で TRANSPORT_RECONNECTED が投入され、初回接続では投入されない", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");
    expect(h.playback.streamingEvents.some((e) => e.type === "TRANSPORT_RECONNECTED")).toBe(false);

    h.transport.triggerOpen();
    const reconnected = h.playback.streamingEvents.filter(
      (e) => e.type === "TRANSPORT_RECONNECTED",
    );
    expect(reconnected).toHaveLength(1);
    h.dispose();
  });
});

describe("仕様 07 AC-13 定期テレメトリ更新時の HUD 入力欄フォーカス・DOM 保持", () => {
  it("仕様 07 AC-13: PONG / FPS テレメトリ更新が発生しても仮想キーボードドロワーと YouTube 検索ドロワーの <input> DOM ノードが再構築されない", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    h.transport.triggerControl({
      type: "PAGE_INFO",
      url: "https://www.youtube.com/watch?v=abc",
      title: "YT",
    });
    h.hudRoot.querySelector('[data-action="toggle-keyboard"]')?.click();
    const kbInputBefore = h.hudRoot.querySelector('[data-testid="virtual-keyboard-input"]');
    expect(kbInputBefore).not.toBeNull();

    h.transport.triggerControl({
      type: "PONG",
      clientTimestampMs: h.clock.nowMs() - 32,
      serverTimestampMs: h.clock.nowMs(),
      latestMediaPtsUs: 0,
      mode: "LIVE",
      serverRemainingBufferMs: 0,
      primaryRenderedPts: null,
      primaryFeedbackAgeMs: null,
      primaryTargetBufferMs: 10_000,
      primaryMode: "LIVE",
    });
    h.playback.stats = { ...h.playback.stats, renderedFps: 59 };
    h.store.syncPlaybackHudMetrics();

    expect(h.hudRoot.querySelector('[data-testid="virtual-keyboard-input"]')).toBe(kbInputBefore);
    expect(h.hudRoot.querySelector('[data-testid="hud-rtt-text"]')?.textContent).toBe("32ms");
    expect(h.hudRoot.querySelector('[data-testid="hud-fps-badge"]')?.textContent).toBe("59 FPS");

    // YouTube 検索ドロワーも 1 秒周期のテレメトリ更新で再構築されない。
    h.hudRoot.querySelector('[data-action="toggle-youtube-search"]')?.click();
    const ytInputBefore = h.hudRoot.querySelector('[data-testid="hud-youtube-input"]');
    expect(ytInputBefore).not.toBeNull();
    h.playback.stats = { ...h.playback.stats, renderedFps: 60 };
    h.store.syncPlaybackHudMetrics();
    expect(h.hudRoot.querySelector('[data-testid="hud-youtube-input"]')).toBe(ytInputBefore);

    h.dispose();
  });
});

describe("仕様 07 AC-14 HUD 要素位置の固定と 2 段 Local/Server バッファ表示", () => {
  it("仕様 07 AC-14: テレメトリ各スロットと品質トグルが固定幅 CSS で定義され、BUF / HOLD 時に 2 段 Local/Server 表記と各上限に応じた 5:5 の 2 色ゲージを描画する", async () => {
    const css = fs.readFileSync(path.join(clientDir, "src/ui/styles.css"), "utf8");
    expect(css).toContain(".hud-rtt-badge {\n  width:");
    expect(css).toContain(".hud-fps-badge {\n  width:");
    expect(css).toContain(".hud-fps-toggle {\n  width:");
    expect(css).toContain(".hud-bitrate-toggle {\n  width:");
    expect(css).toMatch(/\.hud-live-btn\s*\{[^}]*width:\s*\d+px/s);
    expect(css).toMatch(/\.hud-live-gauge\s*\{[^}]*grid-template-columns:\s*1fr 1fr/s);

    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    // BUF 状態: 既定 targetBufferMs=10_000 に対して Local 8.0s は 80%、Server 4.2s は上限 10s に対して 42%
    h.store.dispatch({
      type: "UPDATE_HUD_TELEMETRY",
      patch: {
        modeBadge: "BUF",
        localBufferedMs: 8_000,
        serverBufferedMs: 4_200,
      },
    });
    expect(h.hudRoot.querySelector('[data-testid="hud-live-main"]')?.textContent).toBe("BUF 12.2s");
    expect(h.hudRoot.querySelector('[data-testid="hud-live-sub"]')?.textContent).toContain(
      "Loc 8.0s",
    );
    expect(h.hudRoot.querySelector('[data-testid="hud-live-sub"]')?.textContent).toContain(
      "Srv 4.2s",
    );
    expect(h.hudRoot.querySelector('[data-testid="hud-live-gauge"]')).not.toBeNull();
    expect(
      (h.hudRoot.querySelector(".hud-live-gauge__local") as HTMLElement | null)?.style.width,
    ).toBe("80%");
    expect(
      (h.hudRoot.querySelector(".hud-live-gauge__server") as HTMLElement | null)?.style.width,
    ).toBe("42%");

    // targetBufferMs を 20_000 へ変更すると、同じ 8.0s でも Local ゲージ比率が 40% へ即時追従する
    const currentSettings = h.store.getState().settings;
    if (currentSettings !== null) {
      h.store.dispatch({
        type: "SET_SETTINGS",
        settings: {
          ...currentSettings,
          stream: { ...currentSettings.stream, targetBufferMs: 20_000 },
        },
      });
    }
    expect(
      (h.hudRoot.querySelector(".hud-live-gauge__local") as HTMLElement | null)?.style.width,
    ).toBe("40%");

    // HOLD 状態: 上段に HOLD 合計秒数、下段に Loc / Srv、下端に 2 色ゲージ
    h.store.dispatch({
      type: "UPDATE_HUD_TELEMETRY",
      patch: {
        modeBadge: "HOLD",
        localBufferedMs: 28_400,
        serverBufferedMs: 10_000,
      },
    });
    expect(h.hudRoot.querySelector('[data-testid="hud-live-main"]')?.textContent).toBe(
      "HOLD 38.4s",
    );
    expect(h.hudRoot.querySelector('[data-testid="hud-live-sub"]')?.textContent).toContain(
      "Loc 28.4s",
    );
    expect(h.hudRoot.querySelector('[data-testid="hud-live-sub"]')?.textContent).toContain(
      "Srv 10.0s",
    );
    expect(h.hudRoot.querySelector('[data-testid="hud-live-gauge"]')).not.toBeNull();

    // LIVE 状態（遅延あり）: 上段 LIVE、下段 +287ms、ゲージなし
    h.store.dispatch({
      type: "UPDATE_HUD_TELEMETRY",
      patch: {
        modeBadge: "LIVE",
        localBufferedMs: 0,
        serverBufferedMs: 0,
        liveLatencyOffsetMs: 287,
      },
    });
    expect(h.hudRoot.querySelector('[data-testid="hud-live-main"]')?.textContent).toBe("LIVE");
    expect(h.hudRoot.querySelector('[data-testid="hud-live-sub"]')?.textContent).toBe("+287ms");
    expect(h.hudRoot.querySelector('[data-testid="hud-live-gauge"]')).toBeNull();

    h.dispose();
  });
});

describe("仕様 07 AC-15 YouTube 検索アイコンボタンと下方向オーバーレイドロワー", () => {
  it("仕様 07 AC-15: YouTube 閲覧時のみ検索アイコンボタンを表示し、タップで 3 者相互排他の下方向オーバーレイドロワーを開いて検索遷移でき、非 YouTube 遷移時は自動閉鎖する", async () => {
    const h = createHarness();
    await h.store.bootstrap();
    await h.store.loginPrimaryPin("1234");
    h.authenticateWs("PRIMARY");

    // 非 YouTube ページでは非表示
    expect(h.hudRoot.querySelector('[data-testid="hud-youtube-search"]')).toBeNull();

    // YouTube ページ遷移でアイコンボタンが出現し、タップでドロワー展開＋同期フォーカス
    h.transport.triggerControl({
      type: "PAGE_INFO",
      url: "https://www.youtube.com/watch?v=abc",
      title: "YT",
    });
    const ytBtn = h.hudRoot.querySelector('[data-action="toggle-youtube-search"]');
    expect(ytBtn).not.toBeNull();

    // キーボードドロワーを開いた状態から YouTube 検索ドロワーへ切替（相互排他）
    h.hudRoot.querySelector('[data-action="toggle-keyboard"]')?.click();
    expect(h.store.getState().hud.drawer).toBe("keyboard");

    ytBtn?.click();
    expect(h.store.getState().hud.drawer).toBe("youtube_search");
    expect(h.hudRoot.querySelector('[data-testid="drawer-keyboard"]')).toBeNull();
    expect(h.hudRoot.querySelector('[data-testid="drawer-youtube-search"]')).not.toBeNull();

    const ytInput = h.hudRoot.querySelector('[data-testid="hud-youtube-input"]') as
      | (HTMLInputElement & { dispatchEvent: (e: Event) => boolean })
      | null;
    expect(ytInput).not.toBeNull();
    expect(ytInput?.style.userSelect).toBe("text");
    expect(h.doc.activeElement).toBe(ytInput);

    // 検索語を入力して送信すると YouTube 検索 URL へ遷移しドロワーが閉じる
    if (ytInput !== null) {
      ytInput.value = "tesla model 3";
      ytInput.dispatchEvent({ type: "input" } as Event);
    }
    h.hudRoot.querySelector('[data-action="youtube-search-submit"]')?.click();
    expect(h.store.getState().hud.drawer).toBe("none");
    expect(h.hudRoot.querySelector('[data-testid="drawer-youtube-search"]')).toBeNull();

    // 再度ドロワーを開いた状態で非 YouTube ページへ遷移するとボタン非表示かつドロワー自動閉鎖
    h.hudRoot.querySelector('[data-action="toggle-youtube-search"]')?.click();
    expect(h.store.getState().hud.drawer).toBe("youtube_search");
    h.transport.triggerControl({
      type: "PAGE_INFO",
      url: "https://example.com/",
      title: "Other",
    });
    expect(h.store.getState().hud.drawer).toBe("none");
    expect(h.hudRoot.querySelector('[data-testid="hud-youtube-search"]')).toBeNull();
    expect(h.hudRoot.querySelector('[data-testid="drawer-youtube-search"]')).toBeNull();

    h.dispose();
  });
});
