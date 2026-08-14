const express = require("express");
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const QRCode = require("qrcode");
const { WebSocketServer } = require("ws");

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = Number(process.env.PORT || 3011);
const HOST = process.env.HOST || "0.0.0.0";
const TTL_MS = 60_000;

// In-memory demo store.
// Production: move sessions, account state and replay protection to a database/cache.
const sessions = new Map();
const desktopSockets = new Map();

// --- QR-1.3: Web's own independent device identity + channel ---
// Once linked, Web is authenticated to the backend on its own terms.
// It is never looked up "through" the phone, and nothing below ever
// checks whether the phone is currently online.
const devices = new Map();          // deviceToken -> { deviceId, accountId, linkedAt }
const deviceSockets = new Map();    // deviceToken -> ws (persistent, not 60s-limited)
const messagesByAccount = new Map(); // accountId -> [{ id, from, text, at }]
const phoneState = new Map();          // deviceToken -> { online }
const pendingReconnect = new Map();   // deviceToken -> queued updates

function pendingFor(deviceToken) {
  if (!pendingReconnect.has(deviceToken)) pendingReconnect.set(deviceToken, []);
  return pendingReconnect.get(deviceToken);
}

function phoneFor(deviceToken) {
  if (!phoneState.has(deviceToken)) phoneState.set(deviceToken, { online: true });
  return phoneState.get(deviceToken);
}


function getMessages(accountId) {
  if (!messagesByAccount.has(accountId)) messagesByAccount.set(accountId, []);
  return messagesByAccount.get(accountId);
}

function broadcastToAccountDevices(accountId, message) {
  for (const [token, device] of devices.entries()) {
    if (device.accountId !== accountId) continue;
    const ws = deviceSockets.get(token);
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(message));
  }
}

function requireDevice(req, res, next) {
  const device = devices.get(req.params.deviceToken);
  if (!device) return res.status(401).json({ error: "Unknown device." });
  req.device = device;
  next();
}

app.use(express.json());
app.disable("x-powered-by");
app.use((req,res,next)=>{ res.setHeader("Cache-Control","no-store"); next(); });

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function getLanHosts(req) {
  // Optional explicit override for QA/production.
  if (process.env.PUBLIC_BASE_URL) {
    return [process.env.PUBLIC_BASE_URL.replace(/\/$/, "")];
  }

  const candidates = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const item of entries || []) {
      if (!item || item.family !== "IPv4" || item.internal) continue;
      const ip = item.address;

      // Never expose common VM/host-only addresses to a phone.
      if (
        /^192\.168\.56\./.test(ip) ||
        /^192\.168\.57\./.test(ip) ||
        /^10\.0\.2\./.test(ip) ||
        /^172\.(16|17|18|19|2[0-9]|3[0-1])\./.test(ip)
      ) continue;

      let score = 0;
      if (/^192\.168\.1\./.test(ip)) score += 1000; // user's Wi-Fi LAN
      else if (/^192\.168\./.test(ip)) score += 800;
      else if (/^10\./.test(ip)) score += 500;
      if (/wi-?fi|wireless/i.test(name)) score += 100;
      if (/ethernet|lan/i.test(name)) score += 50;

      candidates.push({ url: `http://${ip}:${PORT}`, score });
    }
  }

  candidates.sort((a,b) => b.score - a.score);
  const unique = [...new Set(candidates.map(x => x.url))];
  if (unique.length) return unique;

  const host = req.headers.host || `localhost:${PORT}`;
  return [`${req.protocol}://${host}`];
}

function getLanHost(req) {
  return getLanHosts(req)[0];
}

function closeSocket(ws) {
  try { ws.close(); } catch (_) {}
}

function broadcast(sessionId, message) {
  const ws = desktopSockets.get(sessionId);
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(message));
  }
}

function terminateSession(session, reason = "expired") {
  if (!session || session.status === "terminated") return;
  session.status = "terminated";
  session.terminatedAt = Date.now();
  session.terminateReason = reason;
  broadcast(session.id, { type: "QR_TERMINATED", reason });
  const ws = desktopSockets.get(session.id);
  if (ws) closeSocket(ws);
  desktopSockets.delete(session.id);
}

function createSession(accountId) {
  // Critical rule: only ONE live QR may exist for this account.
  // Generating a new QR immediately terminates the previous QR.
  for (const session of sessions.values()) {
    if (session.accountId === accountId && session.status === "active") {
      terminateSession(session, "replaced");
    }
  }

  const id = crypto.randomUUID();
  const token = randomToken();
  const session = {
    id,
    accountId,
    token,
    createdAt: Date.now(),
    expiresAt: Date.now() + TTL_MS,
    status: "active",
    phone: null
  };
  sessions.set(id, session);

  setTimeout(() => {
    const current = sessions.get(id);
    if (current && current.status === "active" && Date.now() >= current.expiresAt) {
      terminateSession(current, "expired");
    }
  }, TTL_MS + 100);

  return session;
}

function findByToken(token) {
  for (const session of sessions.values()) {
    if (session.token === token) return session;
  }
  return null;
}

function assertLive(session) {
  if (!session) return { ok: false, code: 404, error: "Link session not found." };
  if (session.status !== "active") return { ok: false, code: 410, error: "This QR has been terminated." };
  if (Date.now() >= session.expiresAt) {
    terminateSession(session, "expired");
    return { ok: false, code: 410, error: "This QR has expired." };
  }
  return { ok: true };
}

app.get("/health", (req,res)=>res.json({ok:true,version:"1.4-mobile-v5",port:PORT}));

app.get("/api/network", (req, res) => {
  const hosts = getLanHosts(req);
  res.json({ hosts, recommended: hosts[0] });
});

app.get("/api/link/new", async (req, res) => {
  // Demo account. Replace with the authenticated desktop user's account ID.
  const accountId = String(req.query.accountId || "demo-account");

  const session = createSession(accountId);
  const base = getLanHost(req);

  // The QR only carries a short-lived opaque link token.
  // It does NOT carry access/refresh tokens or a code for the phone to display.
  const linkUrl = `${base}/mobile?token=${encodeURIComponent(session.token)}`;

  const qrDataUrl = await QRCode.toDataURL(linkUrl, {
    width: 440,
    margin: 1,
    errorCorrectionLevel: "M",
    color: { dark: "#07101f", light: "#ffffff" }
  });

  res.json({
    sessionId: session.id,
    expiresAt: session.expiresAt,
    ttlSeconds: 60,
    linkUrl,
    qrDataUrl,
    mobileBaseUrl: base,
    mobileCandidates: getLanHosts(req)
  });
});

app.get("/api/link/:token", (req, res) => {
  const session = findByToken(req.params.token);
  const result = assertLive(session);
  if (!result.ok) return res.status(result.code).json(result);

  res.json({
    valid: true,
    accountName: "Alex Rogers",
    accountHint: "alex@secure.com",
    expiresAt: session.expiresAt
  });
});

app.post("/api/link/:token/confirm", (req, res) => {
  const session = findByToken(req.params.token);
  const result = assertLive(session);
  if (!result.ok) return res.status(result.code).json(result);

  // In production this endpoint MUST be protected by the phone's existing
  // authenticated session / passkey / biometric flow.
  session.phone = {
    userAgent: req.headers["user-agent"] || "phone",
    confirmedAt: Date.now()
  };
  session.status = "linking";

  broadcast(session.id, { type: "PHONE_CONFIRMED" });

  // Demo Section 7 registration.
  // Replace this with the real device registration call.
  setTimeout(() => {
    const current = sessions.get(session.id);
    if (!current || current.status !== "linking") return;

    current.status = "linked";
    current.linkedAt = Date.now();

    // QR-1.3: mint Web its own device identity right now. This is what
    // Web uses from here on to talk to the backend directly — it is not
    // derived from, or dependent on, the phone's connection.
    const deviceToken = randomToken();
    const deviceId = crypto.randomUUID();
    devices.set(deviceToken, {
      deviceId,
      accountId: current.accountId,
      linkedAt: current.linkedAt
    });
    // Keep the Web device token on the link session so the mobile QA page
    // can retrieve it after the asynchronous linking step completes.
    current.deviceToken = deviceToken;
    phoneFor(deviceToken);
    pendingFor(deviceToken);

    // Never send real credentials in a QR or public page.
    // Production: push tokens over the authenticated linking channel,
    // and issue a real device/session token instead of this demo one.
    broadcast(current.id, {
      type: "ACCOUNT_LINKED",
      device: "Phone",
      linkedAt: current.linkedAt,
      deviceToken
    });
  }, 1200);

  res.json({ ok: true, state: "linking" });
});

// QR-1.3: Web's independent messaging path. No parameter here is ever
// the phone's session, socket, or online status — only Web's own token.
app.get("/api/device/:deviceToken/messages", requireDevice, (req, res) => {
  res.json({ messages: getMessages(req.device.accountId) });
});

app.post("/api/device/:deviceToken/messages", requireDevice, (req, res) => {
  const text = String((req.body && req.body.text) || "").slice(0, 4000).trim();
  if (!text) return res.status(400).json({ error: "Message text required." });

  const list = getMessages(req.device.accountId);
  const msg = { id: crypto.randomUUID(), from: "web", text, at: Date.now() };
  list.push(msg);

  broadcastToAccountDevices(req.device.accountId, { type: "MESSAGE", message: msg });

  // Demo-only: proves the *receive* side also works with no phone
  // involved — a real backend would push messages from other users
  // through this same deviceToken channel.
  setTimeout(() => {
    const reply = {
      id: crypto.randomUUID(),
      from: "contact",
      text: "(mock backend) received: " + text,
      at: Date.now()
    };
    list.push(reply);
    broadcastToAccountDevices(req.device.accountId, { type: "MESSAGE", message: reply });
  }, 900);

  res.json({ ok: true, message: msg });
});


// ---------------------------------------------------------------------------
// TASK 1.4 — Generic phone reconnect / catch-up mock
// The Web client does NOT get Web-specific reconnect logic. The phone's
// reconnect event drains the same generic pending-update queue used by any
// reconnecting device. No "syncing" UI is emitted.
// ---------------------------------------------------------------------------
app.get("/api/mock/phone/:deviceToken/state", requireDevice, (req, res) => {
  const state = phoneFor(req.params.deviceToken);
  res.json({
    online: state.online,
    pending: pendingFor(req.params.deviceToken).length
  });
});

app.post("/api/mock/phone/:deviceToken/offline", requireDevice, (req, res) => {
  const token = req.params.deviceToken;
  phoneFor(token).online = false;
  res.json({ ok: true, online: false });
});

app.post("/api/mock/phone/:deviceToken/missed-message", requireDevice, (req, res) => {
  const token = req.params.deviceToken;
  const device = devices.get(token);
  const text = String((req.body && req.body.text) || "Message received while phone was offline.")
    .trim().slice(0, 4000);

  const message = {
    id: crypto.randomUUID(),
    from: "contact",
    text,
    at: Date.now()
  };

  if (phoneFor(token).online) {
    getMessages(device.accountId).push(message);
    broadcastToAccountDevices(device.accountId, { type: "MESSAGE", message });
  } else {
    pendingFor(token).push(message);
  }

  res.json({
    ok: true,
    queued: !phoneFor(token).online,
    message
  });
});

app.post("/api/mock/phone/:deviceToken/online", requireDevice, (req, res) => {
  const token = req.params.deviceToken;
  const device = devices.get(token);
  phoneFor(token).online = true;

  // Generic reconnect catch-up: replay missed updates and nothing else.
  const queued = pendingFor(token).splice(0);

  for (const message of queued) {
    getMessages(device.accountId).push(message);
    broadcastToAccountDevices(device.accountId, { type: "MESSAGE", message });
  }

  // This event is deliberately non-visual. The Web client may observe it for
  // diagnostics, but it must not render a spinner/banner/"syncing" state.
  broadcastToAccountDevices(device.accountId, {
    type: "DEVICE_RECONNECTED",
    caughtUp: queued.length
  });

  res.json({
    ok: true,
    online: true,
    caughtUp: queued.length
  });
});


app.get("/api/link/:token/device", (req, res) => {
  const session = findByToken(req.params.token);
  if (!session || !session.deviceToken || session.status !== "linked") {
    return res.status(404).json({ error: "Link is not complete yet." });
  }
  res.json({ deviceToken: session.deviceToken });
});

app.get("/mobile", (req, res) => {
  res.send(fs.readFileSync(path.join(__dirname, "mobile.html"), "utf8"));
});

app.get("/phone/link/:token", (req, res) => {
  res.send(fs.readFileSync(path.join(__dirname, "phone.html"), "utf8"));
});

app.get("/qa", (req, res) => res.sendFile(path.join(__dirname, "qa.html")));

app.get("/", (req, res) => {
  res.send(fs.readFileSync(path.join(__dirname, "desktop.html"), "utf8"));
});

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // QR-1.3: this is Web's permanent, independent channel. It is keyed
  // only by deviceToken — it doesn't exist inside `sessions`, doesn't
  // expire at 60s, and has no reference to the phone at all.
  const deviceToken = url.searchParams.get("deviceToken");
  if (deviceToken) {
    const device = devices.get(deviceToken);
    if (!device) { closeSocket(ws); return; }

    const previous = deviceSockets.get(deviceToken);
    if (previous) closeSocket(previous);
    deviceSockets.set(deviceToken, ws);

    ws.on("close", () => {
      if (deviceSockets.get(deviceToken) === ws) deviceSockets.delete(deviceToken);
    });
    return;
  }

  const phoneToken = url.searchParams.get("phoneToken");
  if (phoneToken) {
    if (!devices.has(phoneToken)) {
      closeSocket(ws);
      return;
    }
    // QA-only phone control channel.
    const phoneWsKey = `phone:${phoneToken}`;
    const previousPhone = deviceSockets.get(phoneWsKey);
    if (previousPhone) closeSocket(previousPhone);
    deviceSockets.set(phoneWsKey, ws);
    ws.on("close", () => {
      if (deviceSockets.get(phoneWsKey) === ws) deviceSockets.delete(phoneWsKey);
    });
    return;
  }

  const sessionId = url.searchParams.get("sessionId");

  if (!sessionId || !sessions.has(sessionId)) {
    closeSocket(ws);
    return;
  }

  const session = sessions.get(sessionId);
  if (!assertLive(session).ok) {
    ws.send(JSON.stringify({ type: "QR_TERMINATED", reason: session.terminateReason || "invalid" }));
    closeSocket(ws);
    return;
  }

  const previous = desktopSockets.get(sessionId);
  if (previous) closeSocket(previous);

  desktopSockets.set(sessionId, ws);

  ws.on("close", () => {
    if (desktopSockets.get(sessionId) === ws) desktopSockets.delete(sessionId);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const session of sessions.values()) {
    if (session.status === "active" && now >= session.expiresAt) {
      terminateSession(session, "expired");
    }
  }
}, 1000);

server.listen(PORT, HOST, () => {
  console.log(`Desktop: http://localhost:${PORT}`);
  console.log(`Mobile/QR: ${getLanHost({ headers: { host: `localhost:${PORT}` }, protocol: "http" })}`);
  console.log(`All mobile candidates: ${getLanHosts({ headers: { host: `localhost:${PORT}` }, protocol: "http" }).join(", ")}`);
  console.log(`Keep PC and phone on the same Wi-Fi; allow Node.js through Windows Firewall if prompted.`);
});
