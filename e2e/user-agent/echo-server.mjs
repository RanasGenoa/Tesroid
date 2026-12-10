import http from "node:http";

const PORT = Number(process.env.PORT || 80);

const state = {
  seq: 0,
  requests: [],
  beacons: [],
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const server = http.createServer(async (req, res) => {
  const rawUrl = req.url || "/";
  const pathname = rawUrl.split("?")[0] || "/";

  if (req.method === "GET" && pathname === "/__e2e/health") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && pathname === "/__e2e/state") {
    sendJson(res, 200, { requests: state.requests, beacons: state.beacons });
    return;
  }

  if (req.method === "POST" && pathname === "/__e2e/reset") {
    state.seq = 0;
    state.requests.length = 0;
    state.beacons.length = 0;
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && pathname === "/__e2e/beacon") {
    try {
      const body = await readBody(req);
      const parsed = JSON.parse(body || "{}");
      state.beacons.push({
        seq: state.beacons.length + 1,
        timestampMs: Date.now(),
        ...parsed,
      });
      res.writeHead(204);
      res.end();
    } catch {
      res.writeHead(400);
      res.end();
    }
    return;
  }

  if (req.method === "GET" && pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  const host = String(req.headers.host || "")
    .split(":")[0]
    .toLowerCase();

  state.seq += 1;
  const record = {
    seq: state.seq,
    timestampMs: Date.now(),
    host,
    path: rawUrl,
    method: req.method || "GET",
    headers: { ...req.headers },
  };
  state.requests.push(record);

  if (host === "site-b.test" && pathname === "/redirect-chain") {
    res.writeHead(302, {
      location: "http://site-a.test/hop",
      "cache-control": "no-store",
    });
    res.end();
    return;
  }

  if (host === "site-a.test" && pathname === "/hop") {
    res.writeHead(302, {
      location: "http://site-a.test/final",
      "cache-control": "no-store",
    });
    res.end();
    return;
  }

  const crossDomainLinkHtml =
    host === "site-b.test"
      ? `<a id="cross-domain-link" href="http://site-a.test/target" style="position:fixed;inset:80px 40px 40px 40px;display:flex;align-items:center;justify-content:center;background:#1d4ed8;color:#ffffff;font-size:32px;font-weight:700;text-decoration:none;border-radius:12px;">Go to site-a.test/target</a>`
      : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>E2E Echo (${escapeHtml(host)}${escapeHtml(pathname)})</title>
</head>
<body style="margin:0;padding:16px;background:#0f172a;color:#e2e8f0;font-family:monospace;">
  <h1 id="host">${escapeHtml(host)}${escapeHtml(pathname)}</h1>
  <pre id="server-headers">${escapeHtml(JSON.stringify(record.headers, null, 2))}</pre>
  <pre id="client-navigator">pending</pre>
  ${crossDomainLinkHtml}
  <script>
    (() => {
      const payload = {
        host: location.hostname,
        href: location.href,
        path: location.pathname,
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        userAgentData: navigator.userAgentData
          ? {
              platform: navigator.userAgentData.platform,
              mobile: navigator.userAgentData.mobile,
              brands: navigator.userAgentData.brands,
            }
          : null,
      };
      const target = document.getElementById("client-navigator");
      if (target) {
        target.textContent = JSON.stringify(payload, null, 2);
      }
      fetch("/__e2e/beacon", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(() => {});
    })();
  </script>
</body>
</html>`;

  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store, no-cache, must-revalidate",
  });
  res.end(html);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`E2E echo server listening on 0.0.0.0:${PORT}`);
});
