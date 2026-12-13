"use strict";

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function buildSessionCookie(token, maxAgeSeconds = 7 * 24 * 3600) {
  const parts = [
    `demonix_session=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`
  ];
  if (process.env.COOKIE_SECURE === "true") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function clearSessionCookie() {
  const parts = [
    "demonix_session=",
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0"
  ];
  if (process.env.COOKIE_SECURE === "true") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function readRawBody(req, maxBytes = 262144) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = 262144) {
  const raw = await readRawBody(req, maxBytes);
  if (!raw) return { data: {}, raw: "" };
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw Object.assign(new Error("JSON object expected"), { statusCode: 400 });
    }
    return { data, raw };
  } catch (err) {
    if (err.statusCode) throw err;
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim().slice(0, 64);
  }
  return (req.socket && req.socket.remoteAddress) || "127.0.0.1";
}

module.exports = {
  parseCookies,
  buildSessionCookie,
  clearSessionCookie,
  readRawBody,
  readJsonBody,
  sendJson,
  getClientIp
};
