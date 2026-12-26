"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { generateId, nowIso } = require("./security");
const { recordAudit } = require("./db");

let cachedKeyPair = null;

function getLicenseKeyPair() {
  if (process.env.LICENSE_SIGNING_PRIVATE_KEY && process.env.LICENSE_SIGNING_PUBLIC_KEY) {
    return {
      privateKey: process.env.LICENSE_SIGNING_PRIVATE_KEY.replace(/\\n/g, "\n"),
      publicKey: process.env.LICENSE_SIGNING_PUBLIC_KEY.replace(/\\n/g, "\n")
    };
  }
  if (cachedKeyPair) return cachedKeyPair;

  const keyDir = path.join(__dirname, "..", "data", "license_keys");
  const privPath = path.join(keyDir, "ed25519_private.pem");
  const pubPath = path.join(keyDir, "ed25519_public.pem");

  if (process.env.DATABASE_PATH !== ":memory:" && fs.existsSync(privPath) && fs.existsSync(pubPath)) {
    cachedKeyPair = {
      privateKey: fs.readFileSync(privPath, "utf8"),
      publicKey: fs.readFileSync(pubPath, "utf8")
    };
    return cachedKeyPair;
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });

  if (process.env.DATABASE_PATH !== ":memory:") {
    fs.mkdirSync(keyDir, { recursive: true });
    fs.writeFileSync(privPath, privateKey, { mode: 0o600 });
    fs.writeFileSync(pubPath, publicKey, { mode: 0o644 });
  }

  cachedKeyPair = { privateKey, publicKey };
  return cachedKeyPair;
}

function recordLicenseHistory(db, { licenseId, action, actorUserId = null, details = {} }) {
  db.prepare(`
    INSERT INTO license_history (id, license_id, action, actor_user_id, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(generateId("lhist"), licenseId, action, actorUserId, JSON.stringify(details), nowIso());
}

function issueSignedLicense(db, { userId, organizationId, subscription, plan, deploymentId = null, deliveryModel = "self_hosted", actorUserId = null }) {
  const { privateKey } = getLicenseKeyPair();
  const id = generateId("lic");
  const licenseKeyId = `LIC-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
  const issuedAt = nowIso();
  const expiresAt = (subscription && subscription.current_period_end)
    ? subscription.current_period_end
    : new Date(Date.now() + 30 * 86400_000).toISOString();
  const graceDays = (subscription && subscription.status === "trialing")
    ? 0
    : Math.max(0, Number(process.env.GRACE_PERIOD_DAYS || 7));
  const graceUntil = new Date(new Date(expiresAt).getTime() + graceDays * 86400_000).toISOString();

  const permittedFeatures = [
    "default_deny_policy_engine",
    "taint_tracking",
    "audit_logging",
    "human_approvals",
    "bionic_qwen3_adapter"
  ];
  if (plan.dlp_enabled) permittedFeatures.push("dlp_classifier");
  if (plan.integrations_enabled) permittedFeatures.push("mcp_gateway");

  const payload = {
    licence_id: licenseKeyId,
    customer_id: userId,
    organization_id: organizationId,
    deployment_id: deploymentId,
    deployment_type: deliveryModel,
    product_edition: plan.slug,
    permitted_features: permittedFeatures,
    usage_limits: {
      api_limit_monthly: plan.api_limit_monthly,
      max_agents: plan.max_agents,
      max_users: plan.max_users,
      audit_retention_days: plan.audit_retention_days
    },
    issued_at: issuedAt,
    expires_at: expiresAt,
    grace_until: graceUntil,
    licence_version: "1.0"
  };

  const payloadJson = JSON.stringify(payload);
  const signatureB64 = crypto.sign(null, Buffer.from(payloadJson, "utf8"), privateKey).toString("base64");

  db.prepare(`
    INSERT INTO licenses (
      id, license_key_id, user_id, organization_id, subscription_id, deployment_id,
      delivery_model, product_edition, permitted_features_json, usage_limits_json,
      issued_at, expires_at, grace_until, licence_version, payload_json, signature_b64,
      status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '1.0', ?, ?, 'active', ?, ?)
  `).run(
    id, licenseKeyId, userId, organizationId,
    subscription ? subscription.id : null, deploymentId,
    deliveryModel, plan.slug, JSON.stringify(permittedFeatures), JSON.stringify(payload.usage_limits),
    issuedAt, expiresAt, graceUntil, payloadJson, signatureB64, issuedAt, issuedAt
  );

  recordLicenseHistory(db, {
    licenseId: id,
    action: "issued",
    actorUserId: actorUserId || userId,
    details: { licenseKeyId, deliveryModel, edition: plan.slug, expiresAt }
  });

  return db.prepare("SELECT * FROM licenses WHERE id = ?").get(id);
}

function verifySignedLicense({ payloadJson, signatureB64 }, publicKeyPem = null, db = null) {
  // Fail-closed: any signature mismatch, parse error, revocation, or expiration returns valid: false
  // and MUST NEVER disable ArchonCoreX's default-deny security engine.
  if (!payloadJson || !signatureB64) {
    return { valid: false, reason: "Missing licence payload or signature", enforceDefaultDeny: true };
  }
  const pub = publicKeyPem || getLicenseKeyPair().publicKey;
  let sigOk = false;
  try {
    sigOk = crypto.verify(
      null,
      Buffer.from(payloadJson, "utf8"),
      pub,
      Buffer.from(signatureB64, "base64")
    );
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return { valid: false, reason: "Invalid Ed25519 licence signature (tampering detected)", enforceDefaultDeny: true };
  }

  let payload;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return { valid: false, reason: "Malformed licence payload", enforceDefaultDeny: true };
  }

  if (db) {
    const row = db.prepare("SELECT * FROM licenses WHERE license_key_id = ?").get(payload.licence_id);
    if (!row) {
      return { valid: false, reason: "Licence not found in registry", enforceDefaultDeny: true };
    }
    if (row.status === "revoked") {
      return { valid: false, reason: `Licence revoked: ${row.revocation_reason || "admin action"}`, enforceDefaultDeny: true };
    }
  }

  const now = Date.now();
  const expMs = new Date(payload.expires_at).getTime();
  const graceMs = payload.grace_until ? new Date(payload.grace_until).getTime() : expMs;

  if (now > graceMs) {
    if (db) {
      db.prepare("UPDATE licenses SET status = 'expired', updated_at = ? WHERE license_key_id = ?")
        .run(nowIso(), payload.licence_id);
    }
    return { valid: false, status: "expired", reason: "Licence and grace period have expired", enforceDefaultDeny: true };
  }

  const inGrace = now > expMs;
  if (inGrace && db) {
    db.prepare("UPDATE licenses SET status = 'grace_period', updated_at = ? WHERE license_key_id = ?")
      .run(nowIso(), payload.licence_id);
  }

  return {
    valid: true,
    status: inGrace ? "grace_period" : "active",
    inGracePeriod: inGrace,
    licence: payload,
    enforceDefaultDeny: true
  };
}

function revokeLicense(db, adminUser, licenseId, reason = "Revoked by administrator", ipAddress = "") {
  const lic = db.prepare("SELECT * FROM licenses WHERE id = ? OR license_key_id = ?").get(licenseId, licenseId);
  if (!lic) return { error: "Licence not found.", status: 404 };

  const ts = nowIso();
  db.prepare("UPDATE licenses SET status = 'revoked', revocation_reason = ?, updated_at = ? WHERE id = ?")
    .run(String(reason || "").slice(0, 250), ts, lic.id);

  recordLicenseHistory(db, {
    licenseId: lic.id,
    action: "revoked",
    actorUserId: adminUser.id,
    details: { reason }
  });

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "license.revoked",
    targetType: "license",
    targetId: lic.id,
    metadata: { license_key_id: lic.license_key_id, reason },
    ipAddress
  });

  return { status: 200, revoked: true, license: db.prepare("SELECT * FROM licenses WHERE id = ?").get(lic.id) };
}

function renewLicense(db, licenseId, newExpiresAt, actorUserId = null) {
  const lic = db.prepare("SELECT * FROM licenses WHERE id = ? OR license_key_id = ?").get(licenseId, licenseId);
  if (!lic) return { error: "Licence not found.", status: 404 };
  if (lic.status === "revoked") return { error: "Revoked licences cannot be renewed.", status: 400 };

  const { privateKey } = getLicenseKeyPair();
  const payload = JSON.parse(lic.payload_json);
  const graceDays = Math.max(0, Number(process.env.GRACE_PERIOD_DAYS || 7));
  const graceUntil = new Date(new Date(newExpiresAt).getTime() + graceDays * 86400_000).toISOString();

  payload.expires_at = newExpiresAt;
  payload.grace_until = graceUntil;
  const payloadJson = JSON.stringify(payload);
  const signatureB64 = crypto.sign(null, Buffer.from(payloadJson, "utf8"), privateKey).toString("base64");
  const ts = nowIso();

  db.prepare(`
    UPDATE licenses
    SET expires_at = ?, grace_until = ?, payload_json = ?, signature_b64 = ?, status = 'active', updated_at = ?
    WHERE id = ?
  `).run(newExpiresAt, graceUntil, payloadJson, signatureB64, ts, lic.id);

  recordLicenseHistory(db, {
    licenseId: lic.id,
    action: "renewed",
    actorUserId,
    details: { expiresAt: newExpiresAt }
  });

  return { status: 200, renewed: true, license: db.prepare("SELECT * FROM licenses WHERE id = ?").get(lic.id) };
}

module.exports = {
  getLicenseKeyPair,
  issueSignedLicense,
  verifySignedLicense,
  revokeLicense,
  renewLicense
};
