"use strict";

const { cleanString, generateId, generateToken, nowIso, sha256 } = require("./security");
const { recordAudit } = require("./db");
const { getActiveSubscription } = require("./auth");

function createApiKey(db, user, { name, role = "agent", expiresInDays = null }, ipAddress = "") {
  const cleanName = cleanString(name, 80);
  if (cleanName.length < 2) {
    return { error: "API key name must be at least 2 characters.", status: 400 };
  }
  const keyRole = role === "admin" ? "admin" : "agent";

  const sub = getActiveSubscription(db, user.id);
  if (!sub || sub.status !== "active") {
    return { error: "An active ArchonCoreX subscription is required to issue API keys.", status: 403 };
  }

  const activeCount = db.prepare(`
    SELECT COUNT(*) AS count FROM api_keys WHERE user_id = ? AND status = 'active'
  `).get(user.id).count;

  const maxKeys = Math.max(sub.max_agents * 2, 5);
  if (activeCount >= maxKeys) {
    return { error: `Active key limit reached (${maxKeys}) for your ${sub.plan_name} plan.`, status: 403 };
  }

  const prefix = keyRole === "admin" ? "arch_adm_" : "arch_agt_";
  const rawKey = `${prefix}${generateToken(24)}`;
  const keyPrefix = `${rawKey.slice(0, 15)}...`;
  const keyHash = sha256(rawKey);
  const id = generateId("key");
  const ts = nowIso();

  let expiresAt = null;
  if (expiresInDays && Number(expiresInDays) > 0) {
    const days = Math.min(Number(expiresInDays), 365);
    expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
  }

  db.prepare(`
    INSERT INTO api_keys (
      id, user_id, subscription_id, name, role, key_prefix, key_hash, status, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(id, user.id, sub.id, cleanName, keyRole, keyPrefix, keyHash, expiresAt, ts);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "api_key.created",
    targetType: "api_key",
    targetId: id,
    metadata: { name: cleanName, role: keyRole, key_prefix: keyPrefix },
    ipAddress
  });

  const created = db.prepare(`
    SELECT id, name, role, key_prefix, status, usage_count, last_used_at, expires_at, created_at
    FROM api_keys WHERE id = ?
  `).get(id);

  return {
    status: 201,
    apiKey: created,
    rawSecret: rawKey
  };
}

function revokeApiKey(db, user, keyId, reason = "Revoked by customer", ipAddress = "") {
  const key = db.prepare("SELECT * FROM api_keys WHERE id = ?").get(keyId);
  if (!key || (user.role !== "admin" && key.user_id !== user.id)) {
    return { error: "API key not found.", status: 404 };
  }
  if (key.status === "revoked") {
    return { error: "API key is already revoked.", status: 400 };
  }

  const ts = nowIso();
  const cleanReason = cleanString(reason, 200) || "Revoked by user";
  db.prepare(`
    UPDATE api_keys SET status = 'revoked', revoked_at = ?, revocation_reason = ? WHERE id = ?
  `).run(ts, cleanReason, key.id);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "api_key.revoked",
    targetType: "api_key",
    targetId: key.id,
    metadata: { reason: cleanReason, key_prefix: key.key_prefix },
    ipAddress
  });

  return { status: 200, revoked: true, id: key.id };
}

function rotateApiKey(db, user, keyId, ipAddress = "") {
  const existing = db.prepare("SELECT * FROM api_keys WHERE id = ?").get(keyId);
  if (!existing || (user.role !== "admin" && existing.user_id !== user.id)) {
    return { error: "API key not found.", status: 404 };
  }
  if (existing.status !== "active") {
    return { error: "Only active API keys can be rotated.", status: 400 };
  }

  const created = createApiKey(db, user, { name: `${existing.name} (rotated)`, role: existing.role }, ipAddress);
  if (created.error) return created;

  revokeApiKey(db, user, existing.id, "Rotated to new key", ipAddress);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "api_key.rotated",
    targetType: "api_key",
    targetId: created.apiKey.id,
    metadata: { previous_key_id: existing.id },
    ipAddress
  });

  return created;
}

function getMonthlyUsageCount(db, userId) {
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  return db.prepare(`
    SELECT COUNT(*) AS count FROM api_usage_logs WHERE user_id = ? AND created_at >= ?
  `).get(userId, monthStart.toISOString()).count;
}

function verifyApiKeyAndCheckQuota(db, rawKey, { consume = false, endpoint = "/v1/tool/execute" } = {}) {
  if (!rawKey || typeof rawKey !== "string") {
    return { valid: false, status: 401, reason: "Missing API key" };
  }

  const keyHash = sha256(rawKey.trim());
  const row = db.prepare(`
    SELECT k.*, u.email AS user_email, u.status AS user_status, u.company AS user_company
    FROM api_keys k
    JOIN users u ON u.id = k.user_id
    WHERE k.key_hash = ?
  `).get(keyHash);

  if (!row) {
    return { valid: false, status: 401, reason: "Invalid API key" };
  }
  if (row.status !== "active") {
    return { valid: false, status: 403, reason: `API key is ${row.status}` };
  }
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare("UPDATE api_keys SET status = 'expired' WHERE id = ?").run(row.id);
    return { valid: false, status: 403, reason: "API key has expired" };
  }
  if (row.user_status !== "active") {
    return { valid: false, status: 403, reason: "Customer account is suspended" };
  }

  const sub = getActiveSubscription(db, row.user_id);
  const ent = db.prepare("SELECT * FROM entitlements WHERE user_id = ? AND product_id = 'prod_archoncorex'").get(row.user_id);
  const allowedStatuses = new Set(["active", "trialing", "grace_period"]);
  const effectiveOk = ent
    ? allowedStatuses.has(ent.status) && (!ent.valid_until || new Date(ent.valid_until).getTime() > Date.now() || (ent.status === "grace_period" && ent.grace_until && new Date(ent.grace_until).getTime() > Date.now()))
    : (sub && sub.status === "active");

  if (!sub || !effectiveOk) {
    return { valid: false, status: 403, reason: "Subscription or entitlement is not active" };
  }

  const monthlyLimit = ent ? ent.api_limit_monthly : sub.api_limit_monthly;
  const used = getMonthlyUsageCount(db, row.user_id);
  if (used >= monthlyLimit) {
    return {
      valid: false,
      status: 429,
      reason: "Monthly API quota exceeded",
      monthly_quota: monthlyLimit,
      usage_count: used
    };
  }

  let newUsed = used;
  if (consume) {
    const ts = nowIso();
    db.prepare(`
      INSERT INTO api_usage_logs (id, api_key_id, user_id, endpoint, status_code, created_at)
      VALUES (?, ?, ?, ?, 200, ?)
    `).run(generateId("usg"), row.id, row.user_id, cleanString(endpoint, 120), ts);

    db.prepare(`
      UPDATE api_keys SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?
    `).run(ts, row.id);
    newUsed = used + 1;
  }

  return {
    valid: true,
    status: 200,
    tenant_id: `tenant_${row.user_id}`,
    user_id: row.user_id,
    key_id: row.id,
    role: row.role,
    plan: sub.plan_slug,
    plan_name: sub.plan_name,
    monthly_quota: sub.api_limit_monthly,
    max_agents: sub.max_agents,
    usage_count: newUsed,
    remaining_quota: Math.max(sub.api_limit_monthly - newUsed, 0),
    subscription_status: sub.status,
    expires_at: sub.current_period_end
  };
}

module.exports = {
  createApiKey,
  revokeApiKey,
  rotateApiKey,
  getMonthlyUsageCount,
  verifyApiKeyAndCheckQuota
};
