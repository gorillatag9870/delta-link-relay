const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 10000;
const CODE_TTL_MS = 5 * 60 * 1000;
const rooms = new Map();

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 16_384) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error("Invalid JSON")); }
    });
    req.on("error", reject);
  });
}
function newCode() {
  let code;
  do { code = String(100000 + crypto.randomInt(900000)); }
  while (rooms.has(code));
  return code;
}
function cleanExpired() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.createdAt > CODE_TTL_MS) rooms.delete(code);
  }
}
function roomFor(body) {
  const room = rooms.get(String(body.code || ""));
  if (!room) return null;
  const token = String(body.token || "");
  if (token !== room.hostToken && token !== room.guestToken) return null;
  return room;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return send(res, 204, {});
  cleanExpired();
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/") {
    return send(res, 200, { name: "Delta Link Relay", status: "online", endpoints: ["/health", "/api/create", "/api/join", "/api/poll", "/api/send", "/api/reply", "/api/close"] });
  }
  if (req.method === "GET" && url.pathname === "/health") {
    return send(res, 200, { ok: true, service: "delta-link-relay" });
  }

  let body = {};
  if (["POST", "GET"].includes(req.method)) {
    if (req.method === "POST") {
      try { body = await readBody(req); }
      catch (e) { return send(res, 400, { ok: false, error: e.message }); }
    } else {
      body = Object.fromEntries(url.searchParams.entries());
    }
  }

  if (req.method === "POST" && url.pathname === "/api/create") {
    const code = newCode();
    const hostToken = crypto.randomBytes(24).toString("hex");
    rooms.set(code, {
      createdAt: Date.now(), hostToken, guestToken: null,
      messages: [], nextId: 1, hostOnline: true, guestOnline: false
    });
    return send(res, 200, { ok: true, code, token: hostToken, expiresIn: CODE_TTL_MS });
  }

  if (req.method === "POST" && url.pathname === "/api/join") {
    const room = rooms.get(String(body.code || ""));
    if (!room || Date.now() - room.createdAt > CODE_TTL_MS)
      return send(res, 404, { ok: false, error: "Pairing code not found or expired" });
    if (room.guestToken) return send(res, 409, { ok: false, error: "Pairing code already used" });
    room.guestToken = crypto.randomBytes(24).toString("hex");
    room.guestOnline = true;
    return send(res, 200, { ok: true, token: room.guestToken });
  }

  if (req.method === "POST" && url.pathname === "/api/poll") {
    const room = roomFor(body);
    if (!room) return send(res, 403, { ok: false, error: "Invalid code or token" });
    const since = Number(body.since || 0);
    const messages = room.messages.filter(m => m.id > since);
    if (body.token === room.hostToken) room.hostOnline = true;
    else room.guestOnline = true;
    return send(res, 200, { ok: true, messages, lastId: room.nextId - 1, guestOnline: room.guestOnline, hostOnline: room.hostOnline });
  }

  if (req.method === "POST" && (url.pathname === "/api/send" || url.pathname === "/api/reply")) {
    const room = roomFor(body);
    if (!room) return send(res, 403, { ok: false, error: "Invalid code or token" });
    const from = body.token === room.hostToken ? "host" : "guest";
    const text = String(body.message ?? body.url ?? body.text ?? "").slice(0, 4000);
    if (!text) return send(res, 400, { ok: false, error: "Message is empty" });
    room.messages.push({ id: room.nextId++, from, type: url.pathname.endsWith("reply") ? "reply" : "message", message: text, at: Date.now() });
    if (room.messages.length > 100) room.messages.splice(0, room.messages.length - 100);
    return send(res, 200, { ok: true, id: room.nextId - 1 });
  }

  if (req.method === "POST" && url.pathname === "/api/close") {
    const room = roomFor(body);
    if (!room) return send(res, 403, { ok: false, error: "Invalid code or token" });
    rooms.delete(String(body.code));
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { ok: false, error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Delta Link Relay listening on port ${PORT}`);
});
