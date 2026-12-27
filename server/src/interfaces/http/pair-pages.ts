export { renderAdminPairingHtml } from "./pair-admin-page.js";

// Spec: docs/specs/07-ui-hud-settings.md#2.6 / AC-25・AC-26 (タッチ専用・localStorage 不使用・<video> 不使用)
export const PAIR_BASE_STYLE = `
  :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body { margin: 0; min-height: 100vh; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; padding: 20px; }
  .card { width: 100%; max-width: 560px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
  h1 { margin: 0 0 8px; font-size: 22px; }
  h2 { margin: 20px 0 10px; font-size: 16px; color: #cbd5e1; }
  p { margin: 0 0 16px; color: #94a3b8; font-size: 14px; line-height: 1.5; }
  code { font-family: ui-monospace, SFMono-Regular, monospace; background: #0f172a; padding: 1px 5px; border-radius: 4px; color: #e2e8f0; font-size: 12px; }
  .code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 52px; font-weight: 700; letter-spacing: 0.16em; text-align: center; padding: 20px 12px; margin: 16px 0; background: #0f172a; border: 1px solid #38bdf8; border-radius: 12px; color: #38bdf8; }
  .meta { text-align: center; color: #cbd5e1; font-size: 14px; margin-bottom: 16px; }
  .url-chip { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; padding: 8px 10px; margin: 8px 0 10px; border-radius: 8px; background: #1e293b; border: 1px solid #475569; color: #7dd3fc; word-break: break-all; user-select: text; -webkit-user-select: text; }
  .guide-box { border-color: #38bdf8; }
  .notice-list { margin: 10px 0 0; padding-left: 18px; color: #cbd5e1; font-size: 13px; line-height: 1.55; display: flex; flex-direction: column; gap: 4px; }
  div.notice-list { padding-left: 0; }
  .confirm-panel { margin-top: 12px; padding: 12px; border-radius: 10px; background: #172033; border: 1px solid #f59e0b; display: flex; flex-direction: column; gap: 10px; }
  .confirm-title { margin: 0; font-size: 14px; font-weight: 700; color: #fcd34d; }
  .btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 18px; border-radius: 10px; border: 1px solid transparent; font-size: 15px; font-weight: 600; cursor: pointer; background: #0ea5e9; color: #082f49; }
  .btn:active { transform: scale(0.98); }
  .btn-secondary { background: #334155; color: #f8fafc; }
  .btn-danger { background: #dc2626; color: #fff; }
  .btn-sm { min-height: 38px; padding: 0 12px; font-size: 13px; }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  .item { background: #0f172a; border: 1px solid #334155; border-radius: 12px; padding: 14px; margin-bottom: 10px; }
  .item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; background: #334155; color: #e2e8f0; }
  .badge-on { background: #065f46; color: #d1fae5; }
  .badge-car { background: #075985; color: #e0f2fe; }
  .input { min-height: 42px; padding: 0 12px; border-radius: 8px; border: 1px solid #475569; background: #1e293b; color: #f8fafc; font-size: 15px; flex: 1; min-width: 140px; }
  .banner { padding: 12px 14px; border-radius: 10px; margin-bottom: 12px; font-size: 14px; background: #7f1d1d; color: #fee2e2; }
  .banner-ok { background: #064e3b; color: #d1fae5; }
  .empty { color: #64748b; font-size: 14px; padding: 12px 0; }
  .center { display: flex; justify-content: center; }
`;

export function renderCarPairingHtml(): string {
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
  <title>Tesroid デバイス認証</title>
  <style>${PAIR_BASE_STYLE}</style>
</head>
<body>
  <main class="card">
    <h1>デバイス認証が必要です</h1>
    <p id="status">管理用スマホで下の URL を開き、6 桁コードを確認して「承認する」をタップしてください。</p>
    <div id="admin-url" class="url-chip"></div>
    <div id="code" class="code">------</div>
    <div id="meta" class="meta">コード発行中...</div>
    <div class="center">
      <button id="retry" class="btn" type="button" hidden>新しいコードを発行</button>
    </div>
  </main>
  <script>
  (function () {
    var codeEl = document.getElementById("code");
    var statusEl = document.getElementById("status");
    var metaEl = document.getElementById("meta");
    var adminUrlEl = document.getElementById("admin-url");
    var retryBtn = document.getElementById("retry");
    var pollTimer = null;
    var countTimer = null;
    var currentId = null;
    var expiresAtMs = 0;

    adminUrlEl.textContent = location.origin + "/pair/admin/";

    function clearTimers() {
      if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
      if (countTimer !== null) { clearInterval(countTimer); countTimer = null; }
    }

    function updateCountdown() {
      var remainSec = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
      var mm = String(Math.floor(remainSec / 60));
      var ss = String(remainSec % 60).padStart(2, "0");
      metaEl.textContent = remainSec > 0 ? "有効期限: 残り " + mm + ":" + ss : "有効期限が切れました";
      if (remainSec === 0) {
        retryBtn.hidden = false;
      }
    }

    function startPairing() {
      clearTimers();
      retryBtn.hidden = true;
      codeEl.textContent = "------";
      statusEl.textContent = "管理用スマホで下の URL を開き、6 桁コードを確認して「承認する」をタップしてください。";
      fetch("/pair/api/start", { method: "POST", credentials: "same-origin" })
        .then(function (r) { if (!r.ok) throw new Error("start_failed"); return r.json(); })
        .then(function (data) {
          currentId = data.id;
          expiresAtMs = data.expiresAtMs;
          codeEl.textContent = data.code;
          updateCountdown();
          countTimer = setInterval(updateCountdown, 1000);
          pollTimer = setInterval(pollStatus, 2000);
        })
        .catch(function () {
          metaEl.textContent = "コードの発行に失敗しました。もう一度お試しください。";
          retryBtn.hidden = false;
        });
    }

    function pollStatus() {
      if (!currentId) return;
      fetch("/pair/api/status/" + encodeURIComponent(currentId), { credentials: "same-origin" })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data.state === "approved") {
            clearTimers();
            statusEl.textContent = "承認されました。移動しています...";
            metaEl.textContent = "";
            location.replace("/");
          } else if (data.state === "rejected") {
            clearTimers();
            statusEl.textContent = "この承認申請は拒否されました。";
            metaEl.textContent = "";
            retryBtn.hidden = false;
          } else if (data.state === "expired" || data.state === "unknown") {
            clearTimers();
            statusEl.textContent = "確認コードの有効期限が切れました。";
            metaEl.textContent = "";
            retryBtn.hidden = false;
          }
        })
        .catch(function () {});
    }

    retryBtn.addEventListener("click", startPairing);
    startPairing();
  })();
  </script>
</body>
</html>`;
}
