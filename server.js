"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");

// Load local .env if present (without overriding existing process.env / Render vars)
const envPath = path.join(__dirname, ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}
const { createDatabase } = require("./src/db");
const {
  buildSessionCookie,
  clearSessionCookie,
  getClientIp,
  readJsonBody,
  readRawBody,
  sendJson
} = require("./src/httpHelpers");
const { safeEqualHex, SlidingWindowRateLimiter } = require("./src/security");
const {
  createSupportRequest,
  getCustomerDashboard,
  getSessionUser,
  loginUser,
  logoutSession,
  registerUser,
  requestPasswordReset,
  resetPassword,
  updateCustomerProfile,
  verifyEmailToken
} = require("./src/auth");
const { createApiKey, revokeApiKey, rotateApiKey, verifyApiKeyAndCheckQuota } = require("./src/keys");
const {
  activateSubscriptionFromVerifiedPayment,
  adminVerifyDirectUpi,
  calculatePlanPrice,
  cancelSubscription,
  capturePayPalOrder,
  changeSubscriptionPlan,
  createCheckoutOrder,
  defaultAdapters,
  processWebhookEvent,
  processAdminRefund,
  requestRefund,
  startDeveloperTrial,
  submitDirectUpiUtr,
  verifyDodoCheckout
} = require("./src/billing");
const {
  adminChangeSubscriptionPlan,
  adminSetSubscriptionStatus,
  approveEnterpriseDiscount,
  createChangelogEntry,
  createCoupon,
  createEnterpriseLead,
  createRelease,
  getAdminOverview,
  getCustomerActivity,
  setCouponCampaignStatus,
  setUserStatus,
  toggleCurrency,
  togglePaymentProvider,
  updateCouponEligiblePlans,
  updatePlan,
  updateSupportRequestStatus
} = require("./src/admin");
const { renderInvoicePdf } = require("./src/invoices");
const { confirmMfaEnrollment, disableMfa, setupMfaEnrollment, verifyMfaChallenge } = require("./src/mfa");
const {
  acceptTeamInvitation,
  createOrganization,
  getOrganizationDetails,
  getUserOrganizations,
  inviteTeamMember,
  updateMemberRole
} = require("./src/orgs");
const { registerHybridDeployment, recordDeploymentHeartbeat, updateDeploymentRouting } = require("./src/deployments");
const { issueSignedLicense, revokeLicense, verifySignedLicense } = require("./src/licensing");
const { buildSelfHostedDeploymentBundle, createShortLivedDownloadToken } = require("./src/packages");
const { runPurchaseToDeliveryProvisioning } = require("./src/provisioning");
const { authenticateWithGoogle, getGoogleClientId } = require("./src/googleAuth");
const { sha256 } = require("./src/security");

const port = process.env.PORT || 5175;

const publicFiles = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/archoncorex": ["archoncorex.html", "text/html; charset=utf-8"],
  "/features": ["features.html", "text/html; charset=utf-8"],
  "/docs": ["docs.html", "text/html; charset=utf-8"],
  "/pricing": ["pricing.html", "text/html; charset=utf-8"],
  "/portal": ["portal.html", "text/html; charset=utf-8"],
  "/admin": ["admin.html", "text/html; charset=utf-8"],
  "/enterprise": ["enterprise.html", "text/html; charset=utf-8"],
  "/changelog": ["changelog.html", "text/html; charset=utf-8"],
  "/acceptable-use": ["acceptable-use.html", "text/html; charset=utf-8"],
  "/terms": ["terms.html", "text/html; charset=utf-8"],
  "/privacy": ["privacy.html", "text/html; charset=utf-8"],
  "/refund-policy": ["refund-policy.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/saas.css": ["saas.css", "text/css; charset=utf-8"],
  "/shield.webp": ["shield.webp", "image/webp"],
  "/script.js": ["script.js", "application/javascript; charset=utf-8"],
  "/saas.js": ["saas.js", "application/javascript; charset=utf-8"]
};

const securityHeaders = Object.freeze({
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'"
  ].join("; "),
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()"
});

function createApp(options = {}) {
  const db = createDatabase(options.dbPath);
  const adapters = options.adapters || defaultAdapters;
  const verifyGoogleToken = options.verifyGoogleToken || undefined;
  const authLimiter = new SlidingWindowRateLimiter(60_000, options.authLimit || 80);
  const apiLimiter = new SlidingWindowRateLimiter(60_000, 120);

  function requireAuth(req, res) {
    const session = getSessionUser(db, req);
    if (!session) {
      sendJson(res, 401, { error: "Authentication required." });
      return null;
    }
    return session;
  }

  function requireAdmin(req, res) {
    const session = requireAuth(req, res);
    if (!session) return null;
    if (session.user.role !== "admin") {
      sendJson(res, 403, { error: "Admin access required." });
      return null;
    }
    if (session.mfaEnabled && !session.mfaVerified) {
      sendJson(res, 403, { error: "Admin MFA verification required.", mfaRequired: true });
      return null;
    }
    return session;
  }

  const appServer = http.createServer(async (request, response) => {
    for (const [name, value] of Object.entries(securityHeaders)) {
      response.setHeader(name, value);
    }

    let pathname;
    try {
      pathname = new URL(request.url, "http://localhost").pathname;
    } catch {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Bad request");
      return;
    }

    if (pathname === "/pricing") {
      response.setHeader(
        "Content-Security-Policy",
        [
          "default-src 'self'",
          "script-src 'self' https://checkout.razorpay.com https://cdn-reach.hostinger.com",
          "style-src 'self' 'unsafe-inline' https://cdn-reach.hostinger.com",
          "img-src 'self' data: https://*.razorpay.com https://*.hostinger.com",
          "connect-src 'self' https://lumberjack.razorpay.com https://api.razorpay.com https://*.hostinger.com",
          "object-src 'none'",
          "base-uri 'self'",
          "frame-src https://api.razorpay.com https://checkout.razorpay.com https://*.hostinger.com",
          "frame-ancestors 'none'",
          "form-action 'self'"
        ].join("; ")
      );
    } else if (pathname === "/portal") {
      response.setHeader(
        "Content-Security-Policy",
        [
          "default-src 'self'",
          "script-src 'self' https://accounts.google.com",
          "style-src 'self' https://accounts.google.com 'unsafe-inline'",
          "img-src 'self' data: https://*.googleusercontent.com https://accounts.google.com",
          "connect-src 'self' https://accounts.google.com",
          "object-src 'none'",
          "base-uri 'self'",
          "frame-src https://accounts.google.com",
          "frame-ancestors 'none'",
          "form-action 'self'"
        ].join("; ")
      );
    }

    const ip = getClientIp(request);

    try {
      if (pathname.startsWith("/api/")) {
        const isAuthRoute = pathname.startsWith("/api/auth/");
        const limiter = isAuthRoute ? authLimiter : apiLimiter;
        if (!limiter.check(`${ip}:${isAuthRoute ? "auth" : "api"}`).allowed) {
          sendJson(response, 429, { error: "Too many requests. Please slow down." });
          return;
        }

        if (pathname === "/api/health" && request.method === "GET") {
          sendJson(response, 200, { status: "ok", service: "demonix-unified-billing-saas" });
          return;
        }

        if (pathname === "/api/plans" && request.method === "GET") {
          const plans = db.prepare("SELECT * FROM plans WHERE is_active = 1 ORDER BY sort_order ASC").all()
            .map((p) => ({
              ...p,
              features: JSON.parse(p.features_json || "[]"),
              currency_prices: JSON.parse(p.currency_prices_json || "{}")
            }));
          const currencies = db.prepare("SELECT * FROM currencies WHERE is_active = 1 ORDER BY code ASC").all();
          const providers = db.prepare("SELECT id, name, is_enabled, mode, account_verified, supported_currencies_json FROM payment_providers").all()
            .map((pr) => ({ ...pr, supported_currencies: JSON.parse(pr.supported_currencies_json || "[]") }));
          const cpn = db.prepare("SELECT * FROM coupons WHERE code = 'DEMONIX75'").get();
          let foundingCampaign = null;
          if (cpn) {
            const used = db.prepare("SELECT COUNT(*) AS count FROM coupon_redemptions WHERE coupon_id = ? AND status = 'succeeded'").get(cpn.id).count;
            const remaining = Math.max(0, cpn.max_redemptions - used);
            foundingCampaign = {
              code: cpn.code,
              discountPercent: cpn.discount_value,
              maxRedemptions: cpn.max_redemptions,
              usedRedemptions: used,
              remainingRedemptions: remaining,
              autoApply: Boolean(cpn.auto_apply),
              eligiblePlans: JSON.parse(cpn.eligible_plans_json || "[]"),
              campaignStatus: cpn.campaign_status,
              offerEnded: remaining <= 0 || cpn.campaign_status === "deactivated"
            };
          }
          sendJson(response, 200, { plans, currencies, providers, foundingCampaign });
          return;
        }

        if (pathname === "/api/billing/preview" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const session = getSessionUser(db, request);
          const plan = db.prepare("SELECT * FROM plans WHERE slug = ? AND is_active = 1").get(String(data.planSlug || ""));
          if (!plan) {
            sendJson(response, 404, { error: "Plan not found." });
            return;
          }
          const preview = calculatePlanPrice(db, {
            plan,
            billingCycle: data.billingCycle || "monthly",
            currency: data.currency || "INR",
            couponCode: data.couponCode || "",
            user: session ? session.user : null
          });
          sendJson(response, preview.error ? (preview.status || 400) : 200, preview);
          return;
        }

        if (pathname === "/api/changelog" && request.method === "GET") {
          const entries = db.prepare(`
            SELECT id, version, title, category, summary, details, published_at
            FROM changelog_entries WHERE is_published = 1 ORDER BY published_at DESC
          `).all();
          sendJson(response, 200, { entries });
          return;
        }

        if (pathname === "/api/enterprise/leads" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const result = createEnterpriseLead(db, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : { lead: result.lead });
          return;
        }

        // Auth routes
        if (pathname === "/api/auth/register" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const result = registerUser(db, data, ip);
          if (result.error) {
            sendJson(response, result.status, { error: result.error });
            return;
          }
          sendJson(
            response,
            201,
            {
              user: result.user,
              verificationToken: process.env.NODE_ENV === "production" ? undefined : result.verificationToken
            },
            { "Set-Cookie": buildSessionCookie(result.session.rawToken) }
          );
          return;
        }

        if (pathname === "/api/auth/login" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const result = loginUser(db, data, ip, request.headers["user-agent"] || "");
          if (result.error) {
            sendJson(response, result.status, { error: result.error });
            return;
          }
          sendJson(response, 200, { user: result.user }, { "Set-Cookie": buildSessionCookie(result.session.rawToken) });
          return;
        }

        if (pathname === "/api/auth/google/config" && request.method === "GET") {
          const clientId = getGoogleClientId();
          sendJson(response, 200, { enabled: Boolean(clientId), clientId: clientId || null });
          return;
        }

        if (pathname === "/api/auth/google" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const result = await authenticateWithGoogle(
            db,
            { credential: data.credential, verifier: verifyGoogleToken },
            ip,
            request.headers["user-agent"] || ""
          );
          if (result.error) {
            sendJson(response, result.status, { error: result.error });
            return;
          }
          sendJson(
            response,
            200,
            { user: result.user, linked: result.linked },
            { "Set-Cookie": buildSessionCookie(result.session.rawToken) }
          );
          return;
        }

        if (pathname === "/api/auth/logout" && request.method === "POST") {
          logoutSession(db, request);
          sendJson(response, 200, { loggedOut: true }, { "Set-Cookie": clearSessionCookie() });
          return;
        }

        if (pathname === "/api/auth/me" && request.method === "GET") {
          const session = getSessionUser(db, request);
          if (!session) {
            sendJson(response, 200, { user: null });
            return;
          }
          sendJson(response, 200, {
            user: {
              id: session.user.id,
              email: session.user.email,
              name: session.user.name,
              company: session.user.company,
              country: session.user.country || "IN",
              preferred_currency: session.user.preferred_currency || "INR",
              role: session.user.role,
              email_verified: Boolean(session.user.email_verified)
            }
          });
          return;
        }

        if (pathname === "/api/auth/verify-email" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const result = verifyEmailToken(db, data.token, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/auth/forgot-password" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const result = requestPasswordReset(db, data.email, ip);
          if (result.error) {
            sendJson(response, result.status, { error: result.error });
            return;
          }
          sendJson(response, 200, {
            message: result.message,
            resetToken: process.env.NODE_ENV === "production" ? undefined : result.resetToken
          });
          return;
        }

        if (pathname === "/api/auth/reset-password" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const result = resetPassword(db, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        // Customer Portal routes
        if (pathname === "/api/portal/dashboard" && request.method === "GET") {
          const session = requireAuth(request, response);
          if (!session) return;
          sendJson(response, 200, getCustomerDashboard(db, session.user));
          return;
        }

        if (pathname === "/api/portal/profile" && request.method === "PUT") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = updateCustomerProfile(db, session.user, data, ip);
          sendJson(response, result.status, result);
          return;
        }

        if (pathname === "/api/portal/support" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = createSupportRequest(db, session.user, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : { request: result.request });
          return;
        }

        // Invoice PDF Download
        const pdfMatch = pathname.match(/^\/api\/invoices\/([^/]+)\/pdf$/);
        if (pdfMatch && request.method === "GET") {
          const session = requireAuth(request, response);
          if (!session) return;
          const inv = db.prepare("SELECT * FROM invoices WHERE id = ? OR invoice_number = ?").get(pdfMatch[1], pdfMatch[1]);
          if (!inv || (session.user.role !== "admin" && inv.user_id !== session.user.id)) {
            sendJson(response, 404, { error: "Invoice not found." });
            return;
          }
          const owner = db.prepare("SELECT * FROM users WHERE id = ?").get(inv.user_id);
          const pdfBuf = renderInvoicePdf(inv, owner || session.user);
          response.writeHead(200, {
            "Content-Type": "application/pdf",
            "Content-Disposition": `attachment; filename="${inv.invoice_number}.pdf"`,
            "Content-Length": pdfBuf.length
          });
          response.end(pdfBuf);
          return;
        }

        // API Keys
        if (pathname === "/api/keys" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = createApiKey(db, session.user, data, ip);
          sendJson(
            response,
            result.status,
            result.error ? { error: result.error } : { apiKey: result.apiKey, rawSecret: result.rawSecret }
          );
          return;
        }

        const revokeMatch = pathname.match(/^\/api\/keys\/([^/]+)\/revoke$/);
        if (revokeMatch && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = revokeApiKey(db, session.user, revokeMatch[1], data.reason, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        const rotateMatch = pathname.match(/^\/api\/keys\/([^/]+)\/rotate$/);
        if (rotateMatch && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const result = rotateApiKey(db, session.user, rotateMatch[1], ip);
          sendJson(
            response,
            result.status,
            result.error ? { error: result.error } : { apiKey: result.apiKey, rawSecret: result.rawSecret }
          );
          return;
        }

        // Unified Billing & Checkout
        if (pathname === "/api/billing/start-trial" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const result = startDeveloperTrial(db, session.user, ip);
          sendJson(response, result.status, result.error ? { error: result.error, code: result.code } : { subscription: result.subscription, trialEndsAt: result.trialEndsAt });
          return;
        }

        if (pathname === "/api/billing/checkout" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const proto = String(request.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
          const host = request.headers.host || "";
          const derivedBase = process.env.APP_BASE_URL || (host ? `${proto}://${host}` : "");
          const result = await createCheckoutOrder(db, session.user, { ...data, baseUrl: derivedBase }, ip, adapters);
          sendJson(response, result.status, result.error ? { error: result.error } : { checkout: result.checkout, idempotent: Boolean(result.idempotent) });
          return;
        }

        if (pathname === "/api/billing/verify" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const { orderId, paymentId, signature } = data;
          if (!adapters.razorpay.verifyCheckoutPayment({ providerOrderId: orderId, providerPaymentId: paymentId, signature })) {
            sendJson(response, 400, { error: "Invalid payment signature. Subscription not activated." });
            return;
          }
          const order = db.prepare("SELECT user_id FROM orders WHERE provider_order_id = ?").get(String(orderId || ""));
          if (!order || (order.user_id !== session.user.id && session.user.role !== "admin")) {
            sendJson(response, 404, { error: "Order not found." });
            return;
          }
          const result = activateSubscriptionFromVerifiedPayment(
            db,
            { providerOrderId: orderId, providerPaymentId: paymentId, eventType: "checkout.signature_verified", verifiedViaWebhook: false },
            ip
          );
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/billing/change-plan" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = changeSubscriptionPlan(db, session.user, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/billing/cancel" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = await cancelSubscription(db, session.user, data.subscriptionId, ip, adapters);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/billing/refund-request" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = requestRefund(db, session.user, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/billing/paypal/capture" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = await capturePayPalOrder(db, session.user, data, ip, adapters);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/billing/dodo/verify" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = await verifyDodoCheckout(db, session.user, data, ip, adapters);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/billing/upi/submit-utr" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = submitDirectUpiUtr(db, session.user, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        // Official Raw-Body Signed Webhooks
        if (pathname === "/api/webhooks/razorpay" && request.method === "POST") {
          const rawBody = await readRawBody(request);
          const result = await processWebhookEvent(db, "razorpay", rawBody, request.headers, adapters);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/webhooks/stripe" && request.method === "POST") {
          const rawBody = await readRawBody(request);
          const result = await processWebhookEvent(db, "stripe", rawBody, request.headers, adapters);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/webhooks/paypal" && request.method === "POST") {
          const rawBody = await readRawBody(request);
          const result = await processWebhookEvent(db, "paypal", rawBody, request.headers, adapters);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/webhooks/dodo" && request.method === "POST") {
          const rawBody = await readRawBody(request);
          const result = await processWebhookEvent(db, "dodo", rawBody, request.headers, adapters);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        // MFA routes
        if (pathname === "/api/auth/mfa/setup" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          sendJson(response, 200, setupMfaEnrollment(db, session.user));
          return;
        }

        if (pathname === "/api/auth/mfa/confirm" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = confirmMfaEnrollment(db, session.user, session.sessionId, data.code, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/auth/mfa/verify" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = verifyMfaChallenge(db, session.user, session.sessionId, data.code, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/auth/mfa/disable" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = disableMfa(db, session.user, data.code, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        // Organizations & 5-Role RBAC
        if (pathname === "/api/orgs" && request.method === "GET") {
          const session = requireAuth(request, response);
          if (!session) return;
          sendJson(response, 200, { organizations: getUserOrganizations(db, session.user.id) });
          return;
        }

        if (pathname === "/api/orgs" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = createOrganization(db, session.user, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/orgs/accept-invite" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = acceptTeamInvitation(db, session.user, data.token, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        const orgDetailMatch = pathname.match(/^\/api\/orgs\/([^/]+)$/);
        if (orgDetailMatch && request.method === "GET") {
          const session = requireAuth(request, response);
          if (!session) return;
          const result = getOrganizationDetails(db, session.user, orgDetailMatch[1]);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        const orgInviteMatch = pathname.match(/^\/api\/orgs\/([^/]+)\/invite$/);
        if (orgInviteMatch && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = inviteTeamMember(db, session.user, orgInviteMatch[1], data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        const orgMemberMatch = pathname.match(/^\/api\/orgs\/([^/]+)\/members\/([^/]+)$/);
        if (orgMemberMatch && request.method === "PUT") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = updateMemberRole(db, session.user, orgMemberMatch[1], orgMemberMatch[2], data.role, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        // Deployments & Hybrid Registry
        if (pathname === "/api/deployments" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = registerHybridDeployment(db, session.user, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        const depRoutingMatch = pathname.match(/^\/api\/deployments\/([^/]+)\/routing$/);
        if (depRoutingMatch && request.method === "PUT") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = updateDeploymentRouting(db, session.user, depRoutingMatch[1], data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        const depHbMatch = pathname.match(/^\/api\/deployments\/([^/]+)\/heartbeat$/);
        if (depHbMatch && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const dep = db.prepare("SELECT user_id FROM deployments WHERE id = ?").get(depHbMatch[1]);
          if (!dep || (session.user.role !== "admin" && dep.user_id !== session.user.id)) {
            sendJson(response, 404, { error: "Deployment not found." });
            return;
          }
          const { data } = await readJsonBody(request);
          const result = recordDeploymentHeartbeat(db, depHbMatch[1], data);
          sendJson(response, result.status, result);
          return;
        }

        // Licensing & Self-Hosted Package Downloads
        if (pathname === "/api/licenses/verify" && request.method === "POST") {
          const { data } = await readJsonBody(request);
          const result = verifySignedLicense(
            { payloadJson: typeof data.payload === "string" ? data.payload : JSON.stringify(data.payload || {}), signatureB64: data.signature_b64 },
            null,
            db
          );
          sendJson(response, result.valid ? 200 : 403, result);
          return;
        }

        const licDownloadMatch = pathname.match(/^\/api\/licenses\/([^/]+)\/download$/);
        if (licDownloadMatch && request.method === "GET") {
          const session = requireAuth(request, response);
          if (!session) return;
          const lic = db.prepare("SELECT * FROM licenses WHERE id = ? OR license_key_id = ?").get(licDownloadMatch[1], licDownloadMatch[1]);
          if (!lic || (session.user.role !== "admin" && lic.user_id !== session.user.id)) {
            sendJson(response, 404, { error: "Licence not found." });
            return;
          }
          const body = Buffer.from(JSON.stringify({
            payload: JSON.parse(lic.payload_json),
            signature_b64: lic.signature_b64,
            algorithm: "Ed25519"
          }, null, 2), "utf8");
          response.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="${lic.license_key_id}.lic"`,
            "Content-Length": body.length
          });
          response.end(body);
          return;
        }

        if (pathname === "/api/downloads/request-token" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const lic = db.prepare("SELECT * FROM licenses WHERE user_id = ? AND status IN ('active', 'grace_period') ORDER BY created_at DESC LIMIT 1")
            .get(session.user.id);
          if (!lic) {
            sendJson(response, 403, { error: "An active self-hosted or hybrid licence is required to download deployment packages." });
            return;
          }
          const rel = data.releaseId
            ? db.prepare("SELECT * FROM releases WHERE id = ? AND is_published = 1").get(String(data.releaseId))
            : db.prepare("SELECT * FROM releases WHERE is_published = 1 ORDER BY published_at DESC LIMIT 1").get();
          if (!rel) {
            sendJson(response, 404, { error: "Published release not found." });
            return;
          }
          const tok = createShortLivedDownloadToken(db, {
            userId: session.user.id,
            organizationId: lic.organization_id,
            releaseId: rel.id,
            licenseId: lic.id
          });
          sendJson(response, 201, {
            downloadUrl: `/api/downloads/package/${tok.token}`,
            expiresAt: tok.expiresAt,
            version: rel.version
          });
          return;
        }

        const pkgDlMatch = pathname.match(/^\/api\/downloads\/package\/([^/]+)$/);
        if (pkgDlMatch && request.method === "GET") {
          const session = requireAuth(request, response);
          if (!session) return;
          const row = db.prepare("SELECT * FROM download_tokens WHERE token_hash = ?").get(sha256(pkgDlMatch[1]));
          if (!row || (session.user.role !== "admin" && row.user_id !== session.user.id)) {
            sendJson(response, 403, { error: "Unauthorized or invalid download link." });
            return;
          }
          if (new Date(row.expires_at).getTime() <= Date.now()) {
            sendJson(response, 410, { error: "Download link has expired. Request a new link from your portal." });
            return;
          }
          const rel = db.prepare("SELECT * FROM releases WHERE id = ?").get(row.release_id);
          const lic = db.prepare("SELECT * FROM licenses WHERE id = ?").get(row.license_id);
          if (!rel || !lic || lic.status === "revoked") {
            sendJson(response, 403, { error: "Licence is no longer active." });
            return;
          }
          db.prepare("UPDATE download_tokens SET used_count = used_count + 1 WHERE id = ?").run(row.id);
          const zipBuf = buildSelfHostedDeploymentBundle({ release: rel, license: lic });
          response.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="archoncorex-${rel.version}-${lic.license_key_id}.zip"`,
            "Content-Length": zipBuf.length
          });
          response.end(zipBuf);
          return;
        }

        // Live ArchonCoreX Security Telemetry Proxy (never fabricates metrics)
        if (pathname === "/api/archon/telemetry" && request.method === "GET") {
          const session = requireAuth(request, response);
          if (!session) return;
          const archonBase = (process.env.ARCHON_API_BASE_URL || "").trim().replace(/\/+$/, "");
          if (!archonBase) {
            sendJson(response, 503, { connected: false, error: "ARCHON_API_BASE_URL is not configured." });
            return;
          }
          const adminKey = String(request.headers["x-archon-key"] || "");
          if (!adminKey) {
            sendJson(response, 400, { connected: false, error: "Provide your ArchonCoreX Admin API key in X-Archon-Key header to fetch live telemetry." });
            return;
          }
          try {
            const [agentsRes, metricsRes, approvalsRes, auditRes] = await Promise.all([
              fetch(`${archonBase}/v1/monitoring/agents`, { headers: { "X-API-Key": adminKey } }),
              fetch(`${archonBase}/v1/metrics`, { headers: { "X-API-Key": adminKey } }),
              fetch(`${archonBase}/v1/approvals`, { headers: { "X-API-Key": adminKey } }),
              fetch(`${archonBase}/v1/audit`, { headers: { "X-API-Key": adminKey } })
            ]);
            if (!agentsRes.ok) {
              sendJson(response, agentsRes.status, { connected: false, error: `ArchonCoreX returned ${agentsRes.status}` });
              return;
            }
            sendJson(response, 200, {
              connected: true,
              agents: await agentsRes.json(),
              metrics: metricsRes.ok ? await metricsRes.json() : null,
              approvals: approvalsRes.ok ? await approvalsRes.json() : null,
              audit: auditRes.ok ? await auditRes.json() : null
            });
          } catch (err) {
            sendJson(response, 502, { connected: false, error: `Unable to reach ArchonCoreX backend: ${err.message}` });
          }
          return;
        }

        // ArchonCoreX FastAPI Integration Endpoint
        if (pathname === "/api/integration/archon/verify-key" && request.method === "POST") {
          const expectedSecret = process.env.ARCHON_INTEGRATION_SECRET || "";
          const providedSecret = String(request.headers["x-integration-secret"] || "");
          if (!expectedSecret || !safeEqualHex(expectedSecret, providedSecret)) {
            sendJson(response, 401, { error: "Invalid integration secret." });
            return;
          }
          const { data } = await readJsonBody(request);
          const result = verifyApiKeyAndCheckQuota(db, data.apiKey, {
            consume: Boolean(data.consume),
            endpoint: data.endpoint || "/v1/tool/execute"
          });
          sendJson(response, result.status, result);
          return;
        }

        // Protected Admin Routes
        if (pathname.startsWith("/api/admin/")) {
          const adminSession = requireAdmin(request, response);
          if (!adminSession) return;

          if (pathname === "/api/admin/overview" && request.method === "GET") {
            sendJson(response, 200, getAdminOverview(db));
            return;
          }

          const planMatch = pathname.match(/^\/api\/admin\/plans\/([^/]+)$/);
          if (planMatch && request.method === "PUT") {
            const { data } = await readJsonBody(request);
            const result = updatePlan(db, adminSession.user, planMatch[1], data, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const provMatch = pathname.match(/^\/api\/admin\/providers\/([^/]+)$/);
          if (provMatch && request.method === "PUT") {
            const { data } = await readJsonBody(request);
            const result = togglePaymentProvider(db, adminSession.user, provMatch[1], data, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const curMatch = pathname.match(/^\/api\/admin\/currencies\/([^/]+)$/);
          if (curMatch && request.method === "PUT") {
            const { data } = await readJsonBody(request);
            const result = toggleCurrency(db, adminSession.user, curMatch[1], data, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          if (pathname === "/api/admin/coupons" && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = createCoupon(db, adminSession.user, data, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const couponStatusMatch = pathname.match(/^\/api\/admin\/coupons\/([^/]+)\/status$/);
          if (couponStatusMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = setCouponCampaignStatus(db, adminSession.user, couponStatusMatch[1], data.status, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const couponPlansMatch = pathname.match(/^\/api\/admin\/coupons\/([^/]+)\/eligible-plans$/);
          if (couponPlansMatch && request.method === "PUT") {
            const { data } = await readJsonBody(request);
            const result = updateCouponEligiblePlans(db, adminSession.user, couponPlansMatch[1], data.eligiblePlans, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const entApproveMatch = pathname.match(/^\/api\/admin\/enterprise\/([^/]+)\/approve-discount$/);
          if (entApproveMatch && request.method === "POST") {
            const result = approveEnterpriseDiscount(db, adminSession.user, entApproveMatch[1], ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const refundActionMatch = pathname.match(/^\/api\/admin\/refunds\/([^/]+)$/);
          if (refundActionMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = await processAdminRefund(db, adminSession.user, refundActionMatch[1], data, ip, adapters);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const upiVerifyMatch = pathname.match(/^\/api\/admin\/upi\/([^/]+)\/verify$/);
          if (upiVerifyMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = adminVerifyDirectUpi(db, adminSession.user, upiVerifyMatch[1], data, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const userStatusMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/status$/);
          if (userStatusMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = setUserStatus(db, adminSession.user, userStatusMatch[1], data.status, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const custActMatch = pathname.match(/^\/api\/admin\/customers\/([^/]+)\/activity$/);
          if (custActMatch && request.method === "GET") {
            const result = getCustomerActivity(db, custActMatch[1]);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const subStatusMatch = pathname.match(/^\/api\/admin\/subscriptions\/([^/]+)\/status$/);
          if (subStatusMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = adminSetSubscriptionStatus(db, adminSession.user, subStatusMatch[1], data.status, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const subPlanMatch = pathname.match(/^\/api\/admin\/subscriptions\/([^/]+)\/change-plan$/);
          if (subPlanMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = adminChangeSubscriptionPlan(db, adminSession.user, subPlanMatch[1], data.targetPlanSlug, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const supportMatch = pathname.match(/^\/api\/admin\/support\/([^/]+)$/);
          if (supportMatch && request.method === "PUT") {
            const { data } = await readJsonBody(request);
            const result = updateSupportRequestStatus(db, adminSession.user, supportMatch[1], data, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const adminRevokeMatch = pathname.match(/^\/api\/admin\/keys\/([^/]+)\/revoke$/);
          if (adminRevokeMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = revokeApiKey(db, adminSession.user, adminRevokeMatch[1], data.reason || "Revoked by admin", ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          if (pathname === "/api/admin/changelog" && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = createChangelogEntry(db, adminSession.user, data, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          if (pathname === "/api/admin/releases" && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = createRelease(db, adminSession.user, data, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          const retryProvMatch = pathname.match(/^\/api\/admin\/provisioning\/([^/]+)\/retry$/);
          if (retryProvMatch && request.method === "POST") {
            const result = runPurchaseToDeliveryProvisioning(db, retryProvMatch[1], ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          if (pathname === "/api/admin/licenses/issue" && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const targetUser = db.prepare("SELECT * FROM users WHERE id = ? OR email = ?").get(String(data.userId || ""), String(data.email || "").toLowerCase());
            const plan = db.prepare("SELECT * FROM plans WHERE slug = ?").get(String(data.planSlug || "business"));
            if (!targetUser || !plan) {
              sendJson(response, 404, { error: "Target user or plan not found." });
              return;
            }
            const org = db.prepare("SELECT id FROM organizations WHERE owner_user_id = ? LIMIT 1").get(targetUser.id);
            const lic = issueSignedLicense(db, {
              userId: targetUser.id,
              organizationId: org ? org.id : `org_${targetUser.id}`,
              subscription: { id: null, current_period_end: data.expiresAt || new Date(Date.now() + 365 * 86400_000).toISOString() },
              plan,
              deliveryModel: data.deliveryModel || "self_hosted",
              actorUserId: adminSession.user.id
            });
            sendJson(response, 201, { license: lic });
            return;
          }

          const revLicMatch = pathname.match(/^\/api\/admin\/licenses\/([^/]+)\/revoke$/);
          if (revLicMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = revokeLicense(db, adminSession.user, revLicMatch[1], data.reason, ip);
            sendJson(response, result.status, result.error ? { error: result.error } : result);
            return;
          }

          sendJson(response, 404, { error: "Admin endpoint not found." });
          return;
        }

        sendJson(response, 404, { error: "API endpoint not found." });
        return;
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" });
        response.end();
        return;
      }

      const asset = Object.hasOwn(publicFiles, pathname) ? publicFiles[pathname] : null;
      if (!asset) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Not found");
        return;
      }

      fs.readFile(path.join(__dirname, asset[0]), (error, content) => {
        if (error) {
          response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          response.end("Server error");
          return;
        }
        response.writeHead(200, { "Content-Type": asset[1], "Content-Length": content.length });
        response.end(request.method === "HEAD" ? undefined : content);
      });
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(response, status, { error: status === 500 ? "Internal server error." : err.message });
    }
  });

  appServer.db = db;
  return appServer;
}

const server = createApp();

if (require.main === module) {
  server.listen(port, "0.0.0.0", () => {
    console.log(`DemoniX Unified Billing & ArchonCoreX SaaS running on 0.0.0.0:${port}`);
  });
}

module.exports = { server, securityHeaders, createApp };
