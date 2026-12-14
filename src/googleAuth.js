"use strict";

const { OAuth2Client } = require("google-auth-library");
const { cleanString, generateId, generateToken, hashPassword, nowIso } = require("./security");
const { recordAudit } = require("./db");
const { createSession, sanitizeUser } = require("./auth");
const { sendAdminAlert, sendTransactionalEmail } = require("./notifications");
const { syncToGoogleSheets } = require("./sheetsSync");

function getGoogleClientId() {
  return (process.env.GOOGLE_CLIENT_ID || "").trim();
}

async function verifyGoogleIdToken(idToken) {
  const clientId = getGoogleClientId();
  if (!clientId) {
    throw Object.assign(new Error("Google Sign-In is not configured on this server."), { statusCode: 503 });
  }
  const client = new OAuth2Client(clientId);
  const ticket = await client.verifyIdToken({
    idToken: String(idToken || ""),
    audience: clientId
  });
  return ticket.getPayload();
}

async function authenticateWithGoogle(db, { credential, verifier = verifyGoogleIdToken }, ipAddress = "", userAgent = "") {
  if (!credential || typeof credential !== "string") {
    return { error: "Google ID token (credential) is required.", status: 400 };
  }

  let payload;
  try {
    payload = await verifier(credential);
  } catch (err) {
    return {
      error: err.statusCode === 503 ? err.message : "Invalid or expired Google ID token.",
      status: err.statusCode || 401
    };
  }

  if (!payload || !payload.sub || !payload.email) {
    return { error: "Google token missing required identity claims.", status: 401 };
  }
  if (!payload.email_verified) {
    return { error: "Google account email must be verified before signing in.", status: 403 };
  }

  const googleSub = String(payload.sub);
  const email = cleanString(payload.email, 254).toLowerCase();
  const name = cleanString(payload.name || email.split("@")[0], 120);
  const avatarUrl = cleanString(payload.picture || "", 500);
  const ts = nowIso();

  let user = db.prepare("SELECT * FROM users WHERE google_sub = ?").get(googleSub);
  let action = "auth.google_login";
  let linked = false;

  if (!user) {
    const existingByEmail = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
    if (existingByEmail) {
      if (existingByEmail.status !== "active") {
        return { error: "This account is suspended. Contact support.", status: 403 };
      }
      // Safely link existing verified-email account to Google sub
      const nextProvider = existingByEmail.auth_provider === "google" ? "google" : "linked";
      db.prepare(`
        UPDATE users
        SET google_sub = ?, auth_provider = ?, email_verified = 1, avatar_url = COALESCE(NULLIF(?, ''), avatar_url), updated_at = ?
        WHERE id = ?
      `).run(googleSub, nextProvider, avatarUrl, ts, existingByEmail.id);
      user = db.prepare("SELECT * FROM users WHERE id = ?").get(existingByEmail.id);
      action = "auth.google_account_linked";
      linked = true;
    } else {
      // Register new customer account (never admin!)
      const userId = generateId("usr");
      db.prepare(`
        INSERT INTO users (
          id, email, name, company, password_hash, role, status, email_verified,
          google_sub, auth_provider, avatar_url, created_at, updated_at
        ) VALUES (?, ?, ?, '', ?, 'customer', 'active', 1, ?, 'google', ?, ?, ?)
      `).run(
        userId,
        email,
        name,
        hashPassword(generateToken(32)), // random unusable password until user sets/resets one
        googleSub,
        avatarUrl,
        ts,
        ts
      );
      user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
      action = "customer.google_registered";

      sendTransactionalEmail(db, {
        userId: user.id,
        toEmail: user.email,
        templateKey: "welcome_provisioned",
        context: { organizationName: name, planName: "DemoniX Account", deliveryModel: "portal" }
      });

      syncToGoogleSheets("customer_registered", {
        userId: user.id,
        name,
        email,
        authProvider: "google",
        emailVerified: true
      }).catch(() => {});

      sendAdminAlert(db, {
        eventKey: "new_customer_registered",
        subject: `New Google customer registered: ${email}`,
        summary: `Customer ${name} (${email}) registered via Google Sign-In.`
      });
    }
  } else {
    if (user.status !== "active") {
      return { error: "This account is suspended. Contact support.", status: 403 };
    }
    if (avatarUrl && avatarUrl !== user.avatar_url) {
      db.prepare("UPDATE users SET avatar_url = ?, updated_at = ? WHERE id = ?").run(avatarUrl, ts, user.id);
    }
  }

  const session = createSession(db, user.id, ipAddress, userAgent);
  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action,
    targetType: "user",
    targetId: user.id,
    metadata: { linked, auth_provider: user.auth_provider },
    ipAddress
  });

  return {
    status: 200,
    user: sanitizeUser(user),
    session,
    linked
  };
}

module.exports = {
  getGoogleClientId,
  verifyGoogleIdToken,
  authenticateWithGoogle
};
