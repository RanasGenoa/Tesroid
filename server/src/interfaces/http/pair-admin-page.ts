import { PAIR_BASE_STYLE } from "./pair-pages.js";

// Spec: docs/specs/07-ui-hud-settings.md#2.6 / AC-25・AC-26 (タッチ専用・localStorage 不使用・<video> 不使用)
export function renderAdminPairingHtml(): string {
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
  <title>Tesroid デバイス認証管理</title>
  <style>${PAIR_BASE_STYLE}</style>
</head>
<body>
  <main class="card">
    <h1>Tesroid デバイス認証管理</h1>
    <p>管理用スマホから車の承認申請と登録済み端末を管理します。</p>
    <div id="banner"></div>

    <section id="bookmark-guide" class="item guide-box">
      <div class="item-head">
        <strong>この画面を必ずブックマークしてください</strong>
      </div>
      <div id="admin-url-display" class="url-chip"></div>
      <div class="row">
        <button id="copy-url-btn" class="btn btn-sm" type="button">管理 URL をコピー</button>
        <button id="share-url-btn" class="btn btn-secondary btn-sm" type="button">共有 / ブックマーク</button>
      </div>
      <div id="bookmark-steps" class="notice-list">
        <div><strong>iOS Safari:</strong> 共有ボタン →「ブックマークを追加」または「ホーム画面に追加」</div>
        <div><strong>Android Chrome:</strong> 右上メニュー ⋮ →「☆」または「ホーム画面に追加」</div>
      </div>
      <ul class="notice-list">
        <li><strong>固定ドメインの HTTPS URL が必須</strong>です（再起動等で URL が変わる環境では Cookie が引き継がれず非対応）。</li>
        <li>端末識別は <strong>Cookie</strong> で行うため、別ブラウザ・シークレットモード・Cookie 削除・機種変更では未承認扱いになります。</li>
        <li>万一スマホ紛失等で入れなくなった場合は、サーバーの <code>device-auth.json</code> を削除して再起動すると、設定や Chrome ログインを保持したまま解除できます。</li>
      </ul>
    </section>

    <section id="gate-box" class="item" hidden>
      <div class="item-head">
        <strong>デバイス認証</strong>
        <span id="gate-badge" class="badge">OFF</span>
      </div>
      <div class="row">
        <button id="gate-toggle" class="btn btn-sm" type="button">切り替え</button>
        <button id="refresh-btn" class="btn btn-secondary btn-sm" type="button">更新</button>
      </div>
      <div id="gate-on-confirm" class="confirm-panel" hidden>
        <p class="confirm-title">デバイス認証を ON にする前の確認</p>
        <ul class="notice-list">
          <li>固定ドメインの HTTPS URL で運用していますか？（動的 URL では使えません）</li>
          <li>別ブラウザ・シークレット・Cookie 削除・機種変更でログイン不能になる点を理解しましたか？</li>
          <li>この <code>/pair/admin/</code> をブックマーク（またはホーム画面に追加）しましたか？</li>
          <li>緊急時はサーバーの <code>device-auth.json</code> を削除＋再起動で解除できます。</li>
        </ul>
        <div class="row">
          <button id="gate-on-confirm-ok" class="btn btn-sm" type="button">理解して ON にする</button>
          <button id="gate-on-confirm-cancel" class="btn btn-secondary btn-sm" type="button">キャンセル</button>
        </div>
      </div>
      <div id="gate-off-confirm" class="confirm-panel" hidden>
        <p class="confirm-title">デバイス認証を OFF にして初期化しますか？</p>
        <ul class="notice-list">
          <li>登録済みの管理用スマホ・車載端末・保留中の申請・未使用の招待はすべて削除されます。</li>
          <li>既存 Cookie と PIN 省略設定はすべて無効化されます。</li>
          <li>再度 ON にする場合は、車載ブラウザの設定画面からスマホ QR 登録をやり直してください。</li>
        </ul>
        <div class="row">
          <button id="gate-off-confirm-ok" class="btn btn-danger btn-sm" type="button">初期化して OFF にする</button>
          <button id="gate-off-confirm-cancel" class="btn btn-secondary btn-sm" type="button">キャンセル</button>
        </div>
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
    var adminUrlEl = document.getElementById("admin-url-display");
    var copyUrlBtn = document.getElementById("copy-url-btn");
    var shareUrlBtn = document.getElementById("share-url-btn");
    var gateBox = document.getElementById("gate-box");
    var gateBadge = document.getElementById("gate-badge");
    var gateToggle = document.getElementById("gate-toggle");
    var gateConfirm = document.getElementById("gate-on-confirm");
    var gateConfirmOk = document.getElementById("gate-on-confirm-ok");
    var gateConfirmCancel = document.getElementById("gate-on-confirm-cancel");
    var gateOffConfirm = document.getElementById("gate-off-confirm");
    var gateOffConfirmOk = document.getElementById("gate-off-confirm-ok");
    var gateOffConfirmCancel = document.getElementById("gate-off-confirm-cancel");
    var refreshBtn = document.getElementById("refresh-btn");
    var pendingEl = document.getElementById("pending-list");
    var deviceEl = document.getElementById("device-list");
    var gateEnabled = false;
    var revokeArmedId = null;
    var revokeTimer = null;
    var pollTimer = null;
    var adminUrl = location.origin + "/pair/admin/";

    adminUrlEl.textContent = adminUrl;

    function showBanner(text, ok) {
      bannerEl.textContent = "";
      if (!text) return;
      var div = document.createElement("div");
      div.className = ok ? "banner banner-ok" : "banner";
      div.textContent = text;
      bannerEl.appendChild(div);
    }

    function el(tag, cls, text) {
      var node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    copyUrlBtn.addEventListener("click", function () {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(adminUrl).then(function () {
          showBanner("管理 URL をコピーしました。メモやブックマークへ保存してください。", true);
        }).catch(function () {
          showBanner("上の URL を長押ししてコピーしてください。", false);
        });
        return;
      }
      var sel = window.getSelection ? window.getSelection() : null;
      if (sel && document.createRange) {
        var range = document.createRange();
        range.selectNodeContents(adminUrlEl);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      showBanner("上の URL を長押ししてコピーしてください。", true);
    });

    shareUrlBtn.addEventListener("click", function () {
      if (navigator.share && typeof navigator.share === "function") {
        navigator.share({ title: "Tesroid デバイス認証管理", url: adminUrl }).catch(function () {});
        return;
      }
      showBanner("ブラウザの共有／メニューから「ブックマーク」または「ホーム画面に追加」を選択してください。", true);
    });

    function formatTime(ms) {
      try {
        return new Date(ms).toLocaleString("ja-JP", { hour12: false });
      } catch (e) {
        return "";
      }
    }

    function renderPending(items) {
      pendingEl.textContent = "";
      if (!items || items.length === 0) {
        pendingEl.appendChild(el("div", "empty", "現在、承認待ちの申請はありません。"));
        return;
      }
      items.forEach(function (item) {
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
            if (!r.ok) { showBanner("解除できませんでした（デバイス認証 ON 中の最後の管理端末は解除不可）。", false); return; }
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
            showBanner("管理用スマホとして登録されていません。Tesroid 設定画面の「デバイス認証」から招待 QR を発行して読み取ってください。", false);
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
          gateToggle.textContent = gateEnabled ? "デバイス認証を OFF" : "デバイス認証を ON";
          if (gateEnabled) gateConfirm.hidden = true;
          else gateOffConfirm.hidden = true;
          renderPending(data.pending);
          renderDevices(data.devices);
        })
        .catch(function () {
          showBanner("状態の取得に失敗しました。", false);
        });
    }

    function setGate(nextEnabled) {
      fetch("/pair/api/admin/gate", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: nextEnabled }),
      }).then(function (r) {
        if (!r.ok) {
          return r.json().catch(function () { return {}; }).then(function (err) {
            if (err && err.code === "CAR_DEVICE_REQUIRED") {
              showBanner("車載端末がまだ登録されていません。車載ブラウザの Tesroid 設定画面から初回セットアップを完了してください。", false);
              return;
            }
            showBanner("デバイス認証の切替に失敗しました。", false);
          });
        }
        gateConfirm.hidden = true;
        gateOffConfirm.hidden = true;
        if (!nextEnabled) {
          gateEnabled = false;
          gateBox.hidden = true;
          pendingEl.textContent = "";
          deviceEl.textContent = "";
          if (pollTimer !== null) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
          showBanner("デバイス認証を OFF にし、登録済み端末・Cookie・PIN 省略設定をすべて初期化しました。再度有効にする場合は車載ブラウザの設定画面からやり直してください。", true);
          return;
        }
        loadState(false);
      });
    }

    gateToggle.addEventListener("click", function () {
      if (gateEnabled) {
        gateOffConfirm.hidden = !gateOffConfirm.hidden;
        gateConfirm.hidden = true;
        return;
      }
      gateConfirm.hidden = !gateConfirm.hidden;
      gateOffConfirm.hidden = true;
    });

    gateConfirmOk.addEventListener("click", function () { setGate(true); });
    gateConfirmCancel.addEventListener("click", function () { gateConfirm.hidden = true; });
    gateOffConfirmOk.addEventListener("click", function () { setGate(false); });
    gateOffConfirmCancel.addEventListener("click", function () { gateOffConfirm.hidden = true; });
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
        if (r.ok) showBanner("このスマホを管理端末として登録しました。上のボタンからこの画面をブックマークし、車載画面の案内に従って PIN 入力で車両登録を完了してください。", true);
        else showBanner("招待コードが無効または期限切れです。", false);
        loadState(false);
      }).catch(function () {
        showBanner("登録処理に失敗しました。", false);
      });
    } else {
      loadState(false);
    }
    pollTimer = setInterval(function () { loadState(true); }, 5000);
  })();
  </script>
</body>
</html>`;
}
