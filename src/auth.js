"use strict";

const {
  cleanString,
  generateId,
  generateToken,
  hashPassword,
  isValidEmail,
  nowIso,
  sha256,
  verifyPassword
} = require("./security");
const { recordAudit } = require("./db");
const { parseCookies } = require("./httpHelpers");
const { syncToGoogleSheets } = require("./sheetsSync");
const { sendAdminAlert, sendTransactionalEmail } = require("./notifications");

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;

function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    company: user.company,
    country: user.country || "IN",
    preferred_currency: user.preferred_currency || "INR",
    billing_address: user.billing_address || "",
    tax_id: user.tax_id || "",
    role: user.role,
    status: user.status,
    email_verified: Boolean(user.email_verified),
    created_at: user.created_at
  };
}

function updateCustomerProfile(db, user, body, ipAddress = "") {
  const name = cleanString(body.name, 120) || user.name;
  const company = cleanString(body.company, 140);
  const country = cleanString(body.country, 8).toUpperCase() || user.country || "IN";
  const currency = cleanString(body.preferred_currency, 8).toUpperCase() || user.preferred_currency || "INR";
  const billingAddress = cleanString(body.billing_address, 300);
  const taxId = cleanString(body.tax_id, 64);

  db.prepare(`
    UPDATE users
    SET name = ?, company = ?, country = ?, preferred_currency = ?, billing_address = ?, tax_id = ?, updated_at = ?
    WHERE id = ?
  `).run(name, company, country, currency, billingAddress, taxId, nowIso(), user.id);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "customer.profile_updated",
    targetType: "user",
    targetId: user.id,
    ipAddress
  });

  return { status: 200, user: sanitizeUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id)) };
}

function createSession(db, userId, ipAddress = "", userAgent = "") {
  const rawToken = generateToken(32);
  const tokenHash = sha256(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const id = generateId("ses");
  db.prepare(`
    INSERT INTO sessions (id, user_id, token_hash, expires_at, ip_address, user_agent, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, tokenHash, expiresAt, ipAddress, cleanString(userAgent, 250), nowIso());
  return { rawToken, expiresAt, sessionId: id };
}

function getSessionUser(db, req) {
  const cookies = parseCookies(req.headers.cookie || "");
  const rawToken = cookies.demonix_session;
  if (!rawToken) return null;

  const tokenHash = sha256(rawToken);
  const row = db.prepare(`
    SELECT s.id AS session_id, s.expires_at, s.mfa_verified, u.*,
           COALESCE(m.enabled, 0) AS mfa_enabled
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN user_mfa m ON m.user_id = u.id
    WHERE s.token_hash = ?
  `).get(tokenHash);

  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(row.session_id);
    return null;
  }
  if (row.status !== "active") {
    return null;
  }
  return { user: row, sessionId: row.session_id, mfaVerified: Boolean(row.mfa_verified), mfaEnabled: Boolean(row.mfa_enabled) };
}

function registerUser(db, { email, name, company, password }, ipAddress = "") {
  const normalizedEmail = cleanString(email, 254).toLowerCase();
  const cleanName = cleanString(name, 120);
  const cleanCompany = cleanString(company, 140);

  if (!isValidEmail(normalizedEmail)) {
    return { error: "Please enter a valid email address.", status: 400 };
  }
  if (cleanName.length < 2) {
    return { error: "Name must be at least 2 characters.", status: 400 };
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    return { error: "Password must be between 8 and 128 characters.", status: 400 };
  }

  const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(normalizedEmail);
  if (existing) {
    return { error: "An account with this email already exists.", status: 409 };
  }

  const userId = generateId("usr");
  const verifyToken = generateToken(24);
  const verifyExpires = new Date(Date.now() + VERIFY_TTL_MS).toISOString();
  const ts = nowIso();

  db.prepare(`
    INSERT INTO users (
      id, email, name, company, password_hash, role, status, email_verified,
      verification_token_hash, verification_expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'customer', 'active', 0, ?, ?, ?, ?)
  `).run(
    userId,
    normalizedEmail,
    cleanName,
    cleanCompany,
    hashPassword(password),
    sha256(verifyToken),
    verifyExpires,
    ts,
    ts
  );

  recordAudit(db, {
    actorUserId: userId,
    actorEmail: normalizedEmail,
    action: "customer.registered",
    targetType: "user",
    targetId: userId,
    ipAddress
  });

  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  const session = createSession(db, userId, ipAddress);

  syncToGoogleSheets("customer_registered", {
    userId,
    name: cleanName,
    email: normalizedEmail,
    authProvider: "local",
    emailVerified: false
  }).catch(() => {});

  sendAdminAlert(db, {
    eventKey: "new_customer_registered",
    subject: `New customer registered: ${normalizedEmail}`,
    summary: `Customer ${cleanName} (${normalizedEmail}) registered via email/password.`
  });

  return {
    status: 201,
    user: sanitizeUser(user),
    session,
    verificationToken: verifyToken
  };
}

function loginUser(db, { email, password }, ipAddress = "", userAgent = "") {
  const normalizedEmail = cleanString(email, 254).toLowerCase();
  if (!isValidEmail(normalizedEmail) || typeof password !== "string" || !password) {
    return { error: "Invalid email or password.", status: 401 };
  }

  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(normalizedEmail);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return { error: "Invalid email or password.", status: 401 };
  }
  if (user.status !== "active") {
    return { error: "This account is suspended. Contact support.", status: 403 };
  }

  const session = createSession(db, user.id, ipAddress, userAgent);
  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "auth.login",
    targetType: "user",
    targetId: user.id,
    ipAddress
  });

  return {
    status: 200,
    user: sanitizeUser(user),
    session
  };
}

function logoutSession(db, req) {
  const cookies = parseCookies(req.headers.cookie || "");
  if (cookies.demonix_session) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(cookies.demonix_session));
  }
}

function verifyEmailToken(db, token, ipAddress = "") {
  const cleanTok = cleanString(token, 200);
  if (!cleanTok) return { error: "Verification token is required.", status: 400 };
  const tokenHash = sha256(cleanTok);

  const user = db.prepare("SELECT * FROM users WHERE verification_token_hash = ?").get(tokenHash);
  if (!user) return { error: "Invalid or expired verification token.", status: 400 };
  if (user.verification_expires_at && new Date(user.verification_expires_at).getTime() <= Date.now()) {
    return { error: "Verification token has expired.", status: 400 };
  }

  db.prepare(`
    UPDATE users
    SET email_verified = 1, verification_token_hash = NULL, verification_expires_at = NULL, updated_at = ?
    WHERE id = ?
  `).run(nowIso(), user.id);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "customer.email_verified",
    targetType: "user",
    targetId: user.id,
    ipAddress
  });

  return { status: 200, verified: true, email: user.email };
}

function requestPasswordReset(db, email, ipAddress = "") {
  const normalizedEmail = cleanString(email, 254).toLowerCase();
  if (!isValidEmail(normalizedEmail)) {
    return { error: "Please enter a valid email address.", status: 400 };
  }
  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(normalizedEmail);
  if (!user) {
    return { status: 200, message: "If an account exists, a password reset link has been generated." };
  }

  const resetToken = generateToken(24);
  const resetExpires = new Date(Date.now() + RESET_TTL_MS).toISOString();
  db.prepare(`
    UPDATE users SET reset_token_hash = ?, reset_expires_at = ?, updated_at = ? WHERE id = ?
  `).run(sha256(resetToken), resetExpires, nowIso(), user.id);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "customer.password_reset_requested",
    targetType: "user",
    targetId: user.id,
    ipAddress
  });

  return {
    status: 200,
    message: "If an account exists, a password reset link has been generated.",
    resetToken
  };
}

function resetPassword(db, { token, newPassword }, ipAddress = "") {
  const cleanTok = cleanString(token, 200);
  if (!cleanTok) return { error: "Reset token is required.", status: 400 };
  if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
    return { error: "New password must be between 8 and 128 characters.", status: 400 };
  }

  const user = db.prepare("SELECT * FROM users WHERE reset_token_hash = ?").get(sha256(cleanTok));
  if (!user || !user.reset_expires_at || new Date(user.reset_expires_at).getTime() <= Date.now()) {
    return { error: "Invalid or expired reset token.", status: 400 };
  }

  db.prepare(`
    UPDATE users
    SET password_hash = ?, reset_token_hash = NULL, reset_expires_at = NULL, updated_at = ?
    WHERE id = ?
  `).run(hashPassword(newPassword), nowIso(), user.id);

  // Revoke all existing sessions on password reset
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "customer.password_reset_completed",
    targetType: "user",
    targetId: user.id,
    ipAddress
  });

  return { status: 200, message: "Password updated. Please sign in with your new password." };
}

function getActiveSubscription(db, userId) {
  const sub = db.prepare(`
    SELECT s.*, p.slug AS plan_slug, p.name AS plan_name, p.price_monthly_inr, p.price_annual_inr,
           p.api_limit_monthly, p.max_agents, p.max_users, p.dashboard_access,
           p.audit_retention_days, p.approval_workflows, p.support_level, p.deployment_options,
           p.includes_standard_updates
    FROM subscriptions s
    JOIN plans p ON p.id = s.plan_id
    WHERE s.user_id = ?
    ORDER BY s.created_at DESC
    LIMIT 1
  `).get(userId);

  if (!sub) return null;

  // Enforce expiration dynamically if current_period_end has passed
  if (sub.status === "active" && sub.current_period_end) {
    if (new Date(sub.current_period_end).getTime() <= Date.now()) {
      const ts = nowIso();
      db.prepare("UPDATE subscriptions SET status = 'expired', updated_at = ? WHERE id = ?").run(ts, sub.id);
      db.prepare("UPDATE entitlements SET status = 'expired', updated_at = ? WHERE subscription_id = ?").run(ts, sub.id);
      sub.status = "expired";

      const expiredUser = db.prepare("SELECT id, email, name FROM users WHERE id = ?").get(userId);
      if (expiredUser) {
        sendTransactionalEmail(db, {
          userId: expiredUser.id,
          toEmail: expiredUser.email,
          templateKey: "subscription_expired",
          context: { planName: sub.plan_name }
        });
        syncToGoogleSheets("subscription_expired", {
          email: expiredUser.email,
          name: expiredUser.name,
          planName: sub.plan_name
        }).catch(() => {});
        sendAdminAlert(db, {
          eventKey: "subscription_expired",
          subject: `Subscription expired: ${expiredUser.email}`,
          summary: `Subscription ${sub.id} (${sub.plan_name}) for ${expiredUser.email} expired.`
        });
      }
    }
  }
  return sub;
}

function getCustomerDashboard(db, user) {
  const subscription = getActiveSubscription(db, user.id);
  const entitlement = db.prepare("SELECT * FROM entitlements WHERE user_id = ? AND product_id = 'prod_archoncorex'").get(user.id) || null;
  const payments = db.prepare(`
    SELECT p.*, pl.name AS plan_name
    FROM payments p
    JOIN plans pl ON pl.id = p.plan_id
    WHERE p.user_id = ?
    ORDER BY p.created_at DESC
    LIMIT 25
  `).all(user.id);

  const transactions = db.prepare(`
    SELECT t.*, o.plan_id, o.billing_cycle, o.total_minor, o.subtotal_minor, o.discount_minor, o.tax_minor
    FROM transactions t
    JOIN orders o ON o.id = t.order_id
    WHERE t.user_id = ?
    ORDER BY t.created_at DESC
    LIMIT 25
  `).all(user.id);

  const refunds = db.prepare("SELECT * FROM refunds WHERE user_id = ? ORDER BY created_at DESC LIMIT 25").all(user.id);

  const invoices = db.prepare(`
    SELECT * FROM invoices WHERE user_id = ? ORDER BY issued_at DESC LIMIT 25
  `).all(user.id);

  const apiKeys = db.prepare(`
    SELECT id, name, role, key_prefix, status, usage_count, last_used_at, expires_at, revoked_at, revocation_reason, created_at
    FROM api_keys
    WHERE user_id = ?
    ORDER BY created_at DESC
  `).all(user.id);

  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const monthlyUsage = db.prepare(`
    SELECT COUNT(*) AS count FROM api_usage_logs
    WHERE user_id = ? AND created_at >= ?
  `).get(user.id, monthStart.toISOString()).count;

  const supportRequests = db.prepare(`
    SELECT * FROM support_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 25
  `).all(user.id);

  const subscriptionEvents = subscription
    ? db.prepare("SELECT * FROM subscription_events WHERE subscription_id = ? ORDER BY created_at DESC LIMIT 25").all(subscription.id)
    : [];

  const activeSessions = db.prepare(`
    SELECT id, ip_address, user_agent, expires_at, created_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 10
  `).all(user.id);

  const organizations = db.prepare(`
    SELECT o.*, m.role AS member_role
    FROM organizations o
    JOIN organization_members m ON m.organization_id = o.id
    WHERE m.user_id = ? AND m.status = 'active'
  `).all(user.id);

  const orgIds = organizations.map((o) => o.id);
  const deployments = orgIds.length > 0
    ? db.prepare(`SELECT * FROM deployments WHERE user_id = ? OR organization_id IN (${orgIds.map(() => "?").join(",")}) ORDER BY created_at DESC`).all(user.id, ...orgIds)
    : db.prepare("SELECT * FROM deployments WHERE user_id = ? ORDER BY created_at DESC").all(user.id);

  const licenses = db.prepare("SELECT * FROM licenses WHERE user_id = ? ORDER BY created_at DESC").all(user.id);
  const releases = db.prepare("SELECT * FROM releases WHERE is_published = 1 ORDER BY published_at DESC LIMIT 10").all();
  const provisioningJobs = db.prepare("SELECT * FROM provisioning_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT 10").all(user.id);
  const mfaRow = db.prepare("SELECT enabled, verified_at FROM user_mfa WHERE user_id = ?").get(user.id);

  return {
    user: sanitizeUser(user),
    mfa: { enabled: Boolean(mfaRow && mfaRow.enabled), verifiedAt: mfaRow ? mfaRow.verified_at : null },
    organizations,
    deployments,
    licenses,
    releases,
    provisioningJobs,
    subscription,
    entitlement,
    usage: {
      monthly_calls: monthlyUsage,
      monthly_limit: entitlement && ["active", "trialing", "grace_period"].includes(entitlement.status)
        ? entitlement.api_limit_monthly
        : (subscription && subscription.status === "active" ? subscription.api_limit_monthly : 0)
    },
    payments,
    transactions,
    refunds,
    invoices,
    apiKeys,
    supportRequests,
    subscriptionEvents,
    activeSessions,
    archonGatewayUrl: (process.env.ARCHON_API_BASE_URL || "https://archoncorex.onrender.com").trim().replace(/\/+$/, "")
  };
}

function createSupportRequest(db, user, { subject, category, priority, message }, ipAddress = "") {
  const cleanSubject = cleanString(subject, 160);
  const cleanCategory = cleanString(category, 60) || "Technical Support";
  const cleanPriority = ["low", "normal", "high", "urgent"].includes(priority) ? priority : "normal";
  const cleanMessage = cleanString(message, 2000);

  if (cleanSubject.length < 3) return { error: "Subject must be at least 3 characters.", status: 400 };
  if (cleanMessage.length < 10) return { error: "Message must be at least 10 characters.", status: 400 };

  const id = generateId("sup");
  const ts = nowIso();
  db.prepare(`
    INSERT INTO support_requests (id, user_id, subject, category, priority, message, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)
  `).run(id, user.id, cleanSubject, cleanCategory, cleanPriority, cleanMessage, ts, ts);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "support.request_created",
    targetType: "support_request",
    targetId: id,
    ipAddress
  });

  return { status: 201, request: db.prepare("SELECT * FROM support_requests WHERE id = ?").get(id) };
}

module.exports = {
  sanitizeUser,
  createSession,
  updateCustomerProfile,
  getSessionUser,
  registerUser,
  loginUser,
  logoutSession,
  verifyEmailToken,
  requestPasswordReset,
  resetPassword,
  getActiveSubscription,
  getCustomerDashboard,
  createSupportRequest
};
