
const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 10000);
const CODE_TTL_MS = 5 * 60 * 1000;
const AUTO_START_DELAY_SECONDS = Math.min(
  60,
  Math.max(1, Number.parseInt(process.env.AUTO_START_DELAY_SECONDS || "10", 10) || 10)
);
const AUTO_START_DELAY_MS = AUTO_START_DELAY_SECONDS * 1000;

const rooms = new Map();

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", chunk => {
      body += chunk;

      if (body.length > 65536) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });

    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });

    req.on("error", reject);
  });
}

function newCode() {
  let code;

  do {
    code = String(100000 + crypto.randomInt(900000));
  } while (rooms.has(code));

  return code;
}

function stopRoomTimer(room) {
  if (room.startTimer) {
    clearTimeout(room.startTimer);
    room.startTimer = null;
  }
}

function addMessage(room, data) {
  const item = {
    id: room.nextId++,
    at: Date.now(),
    ...data
  };

  room.messages.push(item);

  if (room.messages.length > 100) {
    room.messages.splice(0, room.messages.length - 100);
  }

  return item;
}

function activateRoom(code, room) {
  if (rooms.get(code) !== room || room.connected || !room.guestToken) {
    return;
  }

  room.connected = true;
  room.connectedAt = Date.now();
  room.startTimer = null;

  addMessage(room, {
    from: "system",
    type: "connection_ready",
    message: "Delta Link connection is ready."
  });

  console.log(`Delta Link room ${code} is connected.`);
}

function connectionInfo(room) {
  const remainingMs = room.connected
    ? 0
    : Math.max(0, room.autoStartAt ? room.autoStartAt - Date.now() : 0);

  return {
    connected: room.connected,
    countdownSeconds: room.connected ? 0 : Math.ceil(remainingMs / 1000),
    countdownRemainingMs: remainingMs,
    autoStartAt: room.autoStartAt,
    autoStartDelaySeconds: AUTO_START_DELAY_SECONDS
  };
}

function cleanExpired() {
  const now = Date.now();

  for (const [code, room] of rooms) {
    if (now - room.createdAt > CODE_TTL_MS) {
      stopRoomTimer(room);
      rooms.delete(code);
    }
  }
}

function roomFor(body) {
  const room = rooms.get(String(body.code || ""));

  if (!room) return null;

  const token = String(body.token || "");

  if (token !== room.hostToken && token !== room.guestToken) {
    return null;
  }

  return room;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });

    return res.end();
  }

  cleanExpired();

  const url = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`
  );

  if (req.method === "GET" && url.pathname === "/") {
    return send(res, 200, {
      name: "Delta Link Relay",
      status: "online",
      version: "2.0-binary",
      autoStartDelaySeconds: AUTO_START_DELAY_SECONDS,
      endpoints: [
        "/health",
        "/api/create",
        "/api/join",
        "/api/poll",
        "/api/send",
        "/api/ack",
        "/api/reply",
        "/api/close"
      ]
    });
  }

  if (req.method === "GET" && url.pathname === "/health") {
    return send(res, 200, {
      ok: true,
      service: "delta-link-relay",
      version: "2.0-binary",
      autoStartDelaySeconds: AUTO_START_DELAY_SECONDS
    });
  }

  let body = {};

  if (req.method === "POST") {
    try {
      body = await readBody(req);
    } catch (e) {
      return send(res, 400, {
        ok: false,
        error: e.message
      });
    }
  } else if (req.method === "GET") {
    body = Object.fromEntries(url.searchParams.entries());
  }

  // CREATE PAIRING CODE
  if (req.method === "POST" && url.pathname === "/api/create") {
    const code = newCode();
    const hostToken = crypto.randomBytes(24).toString("hex");

    rooms.set(code, {
      createdAt: Date.now(),
      hostToken,
      guestToken: null,
      messages: [],
      nextId: 1,
      hostOnline: true,
      guestOnline: false,
      autoStartAt: null,
      connectedAt: null,
      connected: false,
      startTimer: null
    });

    return send(res, 200, {
      ok: true,
      code,
      token: hostToken,
      expiresIn: CODE_TTL_MS,
      autoStartDelaySeconds: AUTO_START_DELAY_SECONDS
    });
  }

  // JOIN USING SIX-DIGIT CODE
  if (req.method === "POST" && url.pathname === "/api/join") {
    const code = String(body.code || "");
    const room = rooms.get(code);

    if (!room || Date.now() - room.createdAt > CODE_TTL_MS) {
      return send(res, 404, {
        ok: false,
        error: "Pairing code not found or expired"
      });
    }

    if (room.guestToken) {
      return send(res, 409, {
        ok: false,
        error: "Pairing code already used"
      });
    }

    room.guestToken = crypto.randomBytes(24).toString("hex");
    room.guestOnline = true;
    room.autoStartAt = Date.now() + AUTO_START_DELAY_MS;

    room.startTimer = setTimeout(
      () => activateRoom(code, room),
      AUTO_START_DELAY_MS
    );

    return send(res, 200, {
      ok: true,
      token: room.guestToken,
      status: "countdown",
      ...connectionInfo(room)
    });
  }

  // POLL FOR NEW MESSAGES
  if (req.method === "POST" && url.pathname === "/api/poll") {
    const room = roomFor(body);

    if (!room) {
      return send(res, 403, {
        ok: false,
        error: "Invalid code or token"
      });
    }

    if (!room.connected && room.autoStartAt && Date.now() >= room.autoStartAt) {
      activateRoom(String(body.code), room);
    }

    const since = Number(body.since || 0);
    const messages = room.messages.filter(m => m.id > since);

    if (body.token === room.hostToken) {
      room.hostOnline = true;
    } else {
      room.guestOnline = true;
    }

    return send(res, 200, {
      ok: true,
      messages,
      lastId: room.nextId - 1,
      guestOnline: room.guestOnline,
      hostOnline: room.hostOnline,
      status: room.connected
        ? "connected"
        : (room.guestToken ? "countdown" : "waiting"),
      ...connectionInfo(room)
    });
  }

  // SEND NORMAL OR BINARY MESSAGE
  if (
    req.method === "POST" &&
    (url.pathname === "/api/send" || url.pathname === "/api/reply")
  ) {
    const room = roomFor(body);

    if (!room) {
      return send(res, 403, {
        ok: false,
        error: "Invalid code or token"
      });
    }

    const from = body.token === room.hostToken ? "host" : "guest";
    const isBinary = body.encoding === "binary";

    let message;

    if (isBinary) {
      message = String(body.payload ?? body.message ?? "");

      if (!/^[01]+$/.test(message) || message.length > 32000) {
        return send(res, 400, {
          ok: false,
          error: "Invalid binary packet"
        });
      }
    } else {
      message = String(
        body.message ?? body.url ?? body.text ?? ""
      ).slice(0, 4000);

      if (!message) {
        return send(res, 400, {
          ok: false,
          error: "Message is empty"
        });
      }
    }

    const item = addMessage(room, {
      from,
      type: isBinary
        ? "binary"
        : (url.pathname.endsWith("reply") ? "reply" : "message"),
      encoding: isBinary ? "binary" : "text",
      message,
      payload: isBinary ? message : undefined
    });

    return send(res, 200, {
      ok: true,
      id: item.id,
      encoding: item.encoding,
      ...connectionInfo(room)
    });
  }

  // ACKNOWLEDGE A RECEIVED MESSAGE
  if (req.method === "POST" && url.pathname === "/api/ack") {
    const room = roomFor(body);

    if (!room) {
      return send(res, 403, {
        ok: false,
        error: "Invalid code or token"
      });
    }

    const ackId = Number(body.ackId);

    if (!Number.isInteger(ackId) || ackId < 1) {
      return send(res, 400, {
        ok: false,
        error: "Invalid acknowledgement ID"
      });
    }

    const original = room.messages.find(m => m.id === ackId);
    const from = body.token === room.hostToken ? "host" : "guest";

    if (!original || original.from === from || original.from === "system") {
      return send(res, 404, {
        ok: false,
        error: "Message not found or cannot be acknowledged"
      });
    }

    const ack = addMessage(room, {
      from,
      type: "ack",
      ackOf: ackId,
      message: `ACK:${ackId}`
    });

    return send(res, 200, {
      ok: true,
      ackId,
      id: ack.id
    });
  }

  // CLOSE CONNECTION
  if (req.method === "POST" && url.pathname === "/api/close") {
    const room = roomFor(body);

    if (!room) {
      return send(res, 403, {
        ok: false,
        error: "Invalid code or token"
      });
    }

    stopRoomTimer(room);
    rooms.delete(String(body.code));

    return send(res, 200, {
      ok: true
    });
  }

  return send(res, 404, {
    ok: false,
    error: "Not found"
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Delta Link Relay listening on port ${PORT}`);
  console.log(`Auto-start countdown: ${AUTO_START_DELAY_SECONDS} seconds`);
  console.log("Binary packet support: enabled");
  console.log("Acknowledgements: enabled");
});
