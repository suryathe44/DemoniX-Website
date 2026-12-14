"use strict";

const crypto = require("crypto");
const { nowIso, sha256 } = require("./security");
const { recordAudit } = require("./db");

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function toBase32(buf) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function fromBase32(str) {
  const clean = String(str || "").toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function getMfaKey() {
  const secret = process.env.SESSION_SECRET || "demonix-dev-mfa-fallback-key-32-chars";
  return crypto.createHash("sha256").update(`mfa:${secret}`).digest();
}

function encryptText(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getMfaKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function decryptText(payload) {
  const [ivHex, tagHex, encHex] = String(payload || "").split(":");
  if (!ivHex || !tagHex || !encHex) return "";
  const decipher = crypto.createDecipheriv("aes-256-gcm", getMfaKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]).toString("utf8");
}

function generateTotpCode(secretBase32, counterOffset = 0) {
  const key = fromBase32(secretBase32);
  const step = Math.floor(Date.now() / 1000 / 30) + counterOffset;
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, "0");
}

function verifyTotpCode(secretBase32, code) {
  const cleanCode = String(code || "").trim();
  if (!/^\d{6}$/.test(cleanCode)) return false;
  for (const offset of [-1, 0, 1]) {
    const expected = generateTotpCode(secretBase32, offset);
    if (crypto.timingSafeEqual(Buffer.from(cleanCode), Buffer.from(expected))) {
      return true;
    }
  }
  return false;
}

function setupMfaEnrollment(db, user) {
  const rawSecret = toBase32(crypto.randomBytes(20));
  const recoveryCodes = Array.from({ length: 6 }, () => crypto.randomBytes(4).toString("hex").toUpperCase());
  const hashedCodes = recoveryCodes.map((c) => sha256(c));
  const ts = nowIso();

  const existing = db.prepare("SELECT user_id FROM user_mfa WHERE user_id = ?").get(user.id);
  if (existing) {
    db.prepare(`
      UPDATE user_mfa SET totp_secret_enc = ?, enabled = 0, recovery_codes_json = ?, updated_at = ? WHERE user_id = ?
    `).run(encryptText(rawSecret), JSON.stringify(hashedCodes), ts, user.id);
  } else {
    db.prepare(`
      INSERT INTO user_mfa (user_id, totp_secret_enc, enabled, recovery_codes_json, updated_at)
      VALUES (?, ?, 0, ?, ?)
    `).run(user.id, encryptText(rawSecret), JSON.stringify(hashedCodes), ts);
  }

  const issuer = encodeURIComponent("DemoniX");
  const label = encodeURIComponent(`DemoniX:${user.email}`);
  const otpauthUri = `otpauth://totp/${label}?secret=${rawSecret}&issuer=${issuer}&digits=6&period=30`;

  return { secret: rawSecret, otpauthUri, recoveryCodes };
}

function confirmMfaEnrollment(db, user, sessionId, code, ipAddress = "") {
  const row = db.prepare("SELECT * FROM user_mfa WHERE user_id = ?").get(user.id);
  if (!row) return { error: "MFA enrollment has not been initiated.", status: 400 };
  const secret = decryptText(row.totp_secret_enc);
  if (!verifyTotpCode(secret, code)) {
    return { error: "Invalid 6-digit authenticator code.", status: 400 };
  }
  const ts = nowIso();
  db.prepare("UPDATE user_mfa SET enabled = 1, verified_at = ?, updated_at = ? WHERE user_id = ?").run(ts, ts, user.id);
  if (sessionId) {
    db.prepare("UPDATE sessions SET mfa_verified = 1 WHERE id = ?").run(sessionId);
  }
  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "mfa.enabled",
    targetType: "user",
    targetId: user.id,
    ipAddress
  });
  return { status: 200, enabled: true };
}

function verifyMfaChallenge(db, user, sessionId, code, ipAddress = "") {
  const row = db.prepare("SELECT * FROM user_mfa WHERE user_id = ? AND enabled = 1").get(user.id);
  if (!row) return { error: "MFA is not enabled for this account.", status: 400 };

  const cleanCode = String(code || "").trim().toUpperCase();
  const secret = decryptText(row.totp_secret_enc);
  let valid = verifyTotpCode(secret, cleanCode);

  if (!valid) {
    const recovery = JSON.parse(row.recovery_codes_json || "[]");
    const hashed = sha256(cleanCode);
    const idx = recovery.indexOf(hashed);
    if (idx !== -1) {
      valid = true;
      recovery.splice(idx, 1);
      db.prepare("UPDATE user_mfa SET recovery_codes_json = ?, updated_at = ? WHERE user_id = ?")
        .run(JSON.stringify(recovery), nowIso(), user.id);
    }
  }

  if (!valid) {
    return { error: "Invalid MFA code or recovery code.", status: 401 };
  }

  if (sessionId) {
    db.prepare("UPDATE sessions SET mfa_verified = 1 WHERE id = ?").run(sessionId);
  }
  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "mfa.verified",
    targetType: "session",
    targetId: sessionId || "",
    ipAddress
  });
  return { status: 200, verified: true };
}

function disableMfa(db, user, code, ipAddress = "") {
  const row = db.prepare("SELECT * FROM user_mfa WHERE user_id = ? AND enabled = 1").get(user.id);
  if (!row) return { error: "MFA is not enabled.", status: 400 };
  const secret = decryptText(row.totp_secret_enc);
  if (!verifyTotpCode(secret, code)) {
    return { error: "Valid 6-digit MFA code required to disable MFA.", status: 400 };
  }
  db.prepare("DELETE FROM user_mfa WHERE user_id = ?").run(user.id);
  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "mfa.disabled",
    targetType: "user",
    targetId: user.id,
    ipAddress
  });
  return { status: 200, disabled: true };
}

function getUserMfaStatus(db, userId) {
  const row = db.prepare("SELECT enabled, verified_at FROM user_mfa WHERE user_id = ?").get(userId);
  return { enabled: Boolean(row && row.enabled), verifiedAt: row ? row.verified_at : null };
}

module.exports = {
  generateTotpCode,
  verifyTotpCode,
  setupMfaEnrollment,
  confirmMfaEnrollment,
  verifyMfaChallenge,
  disableMfa,
  getUserMfaStatus
};
