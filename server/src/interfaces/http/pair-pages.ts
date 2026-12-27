// Spec: docs/specs/07-ui-hud-settings.md#2.6 / AC-25 (タッチ専用・localStorage 不使用・<video> 不使用)
const PAIR_BASE_STYLE = `
  :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body { margin: 0; min-height: 100vh; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; padding: 20px; }
  .card { width: 100%; max-width: 560px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
  h1 { margin: 0 0 8px; font-size: 22px; }
  h2 { margin: 20px 0 10px; font-size: 16px; color: #cbd5e1; }
  p { margin: 0 0 16px; color: #94a3b8; font-size: 14px; line-height: 1.5; }
  .code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 52px; font-weight: 700; letter-spacing: 0.16em; text-align: center; padding: 20px 12px; margin: 16px 0; background: #0f172a; border: 1px solid #38bdf8; border-radius: 12px; color: #38bdf8; }
  .meta { text-align: center; color: #cbd5e1; font-size: 14px; margin-bottom: 16px; }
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
  <title>Tesroid 端末承認</title>
  <style>${PAIR_BASE_STYLE}</style>
</head>
<body>
  <main class="card">
    <h1>端末の承認が必要です</h1>
    <p id="status">管理用スマホで下の 6 桁コードを確認し、「承認する」をタップしてください。</p>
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
    var retryBtn = document.getElementById("retry");
    var pollTimer = null;
    var countTimer = null;
    var currentId = null;
    var expiresAtMs = 0;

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
      statusEl.textContent = "管理用スマホで下の 6 桁コードを確認し、「承認する」をタップしてください。";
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

export function renderAdminPairingHtml(): string {
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
  <title>Tesroid 端末管理</title>
  <style>${PAIR_BASE_STYLE}</style>
</head>
<body>
  <main class="card">
    <h1>Tesroid 端末管理</h1>
    <p>車の承認申請と登録済み端末を管理します。</p>
    <div id="banner"></div>
    <section id="gate-box" class="item" hidden>
      <div class="item-head">
        <strong>端末承認ゲート</strong>
        <span id="gate-badge" class="badge">OFF</span>
      </div>
      <div class="row">
        <button id="gate-toggle" class="btn btn-sm" type="button">切り替え</button>
        <button id="refresh-btn" class="btn btn-secondary btn-sm" type="button">更新</button>
      </div>
    </section>
    <h2>承認待ちの申請</h2>
    <div id="pending-list"><div class="empty">読み込み中...</div></div>
    <h2>登録済み端末</h2>
    <div id="device-list"><div class="empty">読み込み中...</div></div>
  </main>
  <script>
  (function () {
    var bannerEl = document.getElementById("banner");
    var gateBox = document.getElementById("gate-box");
    var gateBadge = document.getElementById("gate-badge");
    var gateToggle = document.getElementById("gate-toggle");
    var refreshBtn = document.getElementById("refresh-btn");
    var pendingEl = document.getElementById("pending-list");
    var deviceEl = document.getElementById("device-list");
    var gateEnabled = false;
    var revokeArmedId = null;
    var revokeTimer = null;

    function showBanner(text, ok) {
      bannerEl.textContent = "";
      if (!text) return;
      var div = document.createElement("div");
      div.className = ok ? "banner banner-ok" : "banner";
      div.textContent = text;
      bannerEl.appendChild(div);
    }

    function el(tag, className, text) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function formatTime(ms) {
      var d = new Date(ms);
      return d.toLocaleString("ja-JP");
    }

    function renderPending(pending) {
      pendingEl.textContent = "";
      if (!pending || pending.length === 0) {
        pendingEl.appendChild(el("div", "empty", "承認待ちの申請はありません。"));
        return;
      }
      pending.forEach(function (item) {
        var box = el("div", "item");
        var head = el("div", "item-head");
        head.appendChild(el("strong", "", "コード: " + item.code));
        head.appendChild(el("span", "badge badge-car", item.deviceLabel));
        box.appendChild(head);
        box.appendChild(el("p", "", "ブラウザ: " + item.browserSummary + " / 経路: " + item.networkHint + " / 申請: " + formatTime(item.createdAtMs)));
        var nameInput = el("input", "input");
        nameInput.type = "text";
        nameInput.placeholder = "端末名（例: Model Y 前席）";
        var row = el("div", "row");
        row.appendChild(nameInput);
        var approveBtn = el("button", "btn btn-sm", "承認する");
        approveBtn.type = "button";
        approveBtn.addEventListener("click", function () {
          fetch("/pair/api/admin/pairings/" + encodeURIComponent(item.id) + "/approve", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: nameInput.value, pinless: false }),
          }).then(function (r) {
            if (!r.ok) { showBanner("承認に失敗しました。", false); return; }
            showBanner("端末を承認しました。", true);
            loadState(false);
          });
        });
        var rejectBtn = el("button", "btn btn-secondary btn-sm", "拒否");
        rejectBtn.type = "button";
        rejectBtn.addEventListener("click", function () {
          fetch("/pair/api/admin/pairings/" + encodeURIComponent(item.id) + "/reject", {
            method: "POST",
            credentials: "same-origin",
          }).then(function () { loadState(false); });
        });
        row.appendChild(approveBtn);
        row.appendChild(rejectBtn);
        box.appendChild(row);
        pendingEl.appendChild(box);
      });
    }

    function renderDevices(devices) {
      deviceEl.textContent = "";
      if (!devices || devices.length === 0) {
        deviceEl.appendChild(el("div", "empty", "登録済み端末はありません。"));
        return;
      }
      devices.forEach(function (dev) {
        var box = el("div", "item");
        var head = el("div", "item-head");
        head.appendChild(el("strong", "", dev.name || (dev.kind === "admin" ? "管理用スマホ" : "車載端末")));
        head.appendChild(el("span", dev.kind === "admin" ? "badge" : "badge badge-car", dev.kind === "admin" ? "管理" : "車載"));
        box.appendChild(head);
        box.appendChild(el("p", "", "最終利用: " + formatTime(dev.lastSeenMs)));

        var row = el("div", "row");
        var nameInput = el("input", "input");
        nameInput.type = "text";
        nameInput.value = dev.name;
        nameInput.placeholder = "端末名";
        var saveBtn = el("button", "btn btn-secondary btn-sm", "名前保存");
        saveBtn.type = "button";
        saveBtn.addEventListener("click", function () {
          fetch("/pair/api/admin/devices/" + encodeURIComponent(dev.id), {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: nameInput.value }),
          }).then(function (r) {
            if (!r.ok) { showBanner("名前の更新に失敗しました。", false); return; }
            showBanner("名前を更新しました。", true);
            loadState(false);
          });
        });
        row.appendChild(nameInput);
        row.appendChild(saveBtn);

        if (dev.kind === "car") {
          var pinlessBtn = el("button", dev.pinless ? "btn btn-sm" : "btn btn-secondary btn-sm", dev.pinless ? "PIN 省略: ON" : "PIN 省略: OFF");
          pinlessBtn.type = "button";
          pinlessBtn.addEventListener("click", function () {
            fetch("/pair/api/admin/devices/" + encodeURIComponent(dev.id), {
              method: "PATCH",
              credentials: "same-origin",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ pinless: !dev.pinless }),
            }).then(function () { loadState(false); });
          });
          row.appendChild(pinlessBtn);
        }

        var isArmed = revokeArmedId === dev.id;
        var revokeBtn = el("button", "btn btn-danger btn-sm", isArmed ? "もう一度押して解除" : "解除");
        revokeBtn.type = "button";
        revokeBtn.addEventListener("click", function () {
          if (revokeArmedId !== dev.id) {
            revokeArmedId = dev.id;
            if (revokeTimer !== null) clearTimeout(revokeTimer);
            revokeTimer = setTimeout(function () {
              revokeArmedId = null;
              if (!isEditingInput()) loadState(false);
            }, 5000);
            revokeBtn.textContent = "もう一度押して解除";
            return;
          }
          revokeArmedId = null;
          fetch("/pair/api/admin/devices/" + encodeURIComponent(dev.id), {
            method: "DELETE",
            credentials: "same-origin",
          }).then(function (r) {
            if (!r.ok) { showBanner("解除できませんでした（ゲート有効中の最後の管理端末は解除不可）。", false); return; }
            showBanner("端末を解除しました。", true);
            loadState(false);
          });
        });
        row.appendChild(revokeBtn);
        box.appendChild(row);
        deviceEl.appendChild(box);
      });
    }

    function isEditingInput() {
      var active = document.activeElement;
      if (!active || active.tagName !== "INPUT") return false;
      return pendingEl.contains(active) || deviceEl.contains(active);
    }

    function loadState(skipIfEditing) {
      if (skipIfEditing && isEditingInput()) return;
      fetch("/pair/api/admin/state", { credentials: "same-origin" })
        .then(function (r) {
          if (r.status === 401) {
            gateBox.hidden = true;
            pendingEl.textContent = "";
            deviceEl.textContent = "";
            showBanner("管理用スマホとして登録されていません。Tesroid 設定画面から招待 QR を発行して読み取ってください。", false);
            return null;
          }
          if (!r.ok) throw new Error("state_failed");
          return r.json();
        })
        .then(function (data) {
          if (!data) return;
          if (skipIfEditing && isEditingInput()) return;
          gateBox.hidden = false;
          gateEnabled = Boolean(data.enabled);
          gateBadge.textContent = gateEnabled ? "ON（有効）" : "OFF（無効）";
          gateBadge.className = gateEnabled ? "badge badge-on" : "badge";
          gateToggle.textContent = gateEnabled ? "ゲートを OFF" : "ゲートを ON";
          renderPending(data.pending);
          renderDevices(data.devices);
        })
        .catch(function () {
          showBanner("状態の取得に失敗しました。", false);
        });
    }

    gateToggle.addEventListener("click", function () {
      fetch("/pair/api/admin/gate", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !gateEnabled }),
      }).then(function (r) {
        if (!r.ok) { showBanner("ゲートの切替に失敗しました。", false); return; }
        loadState(false);
      });
    });

    refreshBtn.addEventListener("click", function () { loadState(false); });

    var params = new URLSearchParams(location.search);
    var invite = params.get("invite");
    if (invite) {
      history.replaceState(null, "", location.pathname);
      fetch("/pair/api/admin/enroll", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invite: invite }),
      }).then(function (r) {
        if (r.ok) showBanner("このスマホを管理端末として登録しました。", true);
        else showBanner("招待コードが無効または期限切れです。", false);
        loadState(false);
      }).catch(function () {
        showBanner("登録処理に失敗しました。", false);
      });
    } else {
      loadState(false);
    }
    setInterval(function () { loadState(true); }, 5000);
  })();
  </script>
</body>
</html>`;
}
