"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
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
  verifyEmailToken
} = require("./src/auth");
const { createApiKey, revokeApiKey, rotateApiKey, verifyApiKeyAndCheckQuota } = require("./src/keys");
const {
  activateSubscriptionFromVerifiedPayment,
  cancelSubscription,
  createCheckoutOrder,
  handleFailedPayment,
  handleRefundEvent,
  verifyCheckoutSignature,
  verifyWebhookSignature
} = require("./src/billing");
const {
  createChangelogEntry,
  createEnterpriseLead,
  getAdminOverview,
  setUserStatus,
  updatePlan,
  updateSupportRequestStatus
} = require("./src/admin");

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
  const authLimiter = new SlidingWindowRateLimiter(60_000, 30);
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

    const ip = getClientIp(request);

    try {
      // API Routes
      if (pathname.startsWith("/api/")) {
        const isAuthRoute = pathname.startsWith("/api/auth/");
        const limiter = isAuthRoute ? authLimiter : apiLimiter;
        if (!limiter.check(`${ip}:${isAuthRoute ? "auth" : "api"}`).allowed) {
          sendJson(response, 429, { error: "Too many requests. Please slow down." });
          return;
        }

        // Public endpoints
        if (pathname === "/api/health" && request.method === "GET") {
          sendJson(response, 200, { status: "ok", service: "demonix-archoncorex-saas" });
          return;
        }

        if (pathname === "/api/plans" && request.method === "GET") {
          const plans = db.prepare("SELECT * FROM plans WHERE is_active = 1 ORDER BY sort_order ASC").all()
            .map((p) => ({ ...p, features: JSON.parse(p.features_json || "[]") }));
          sendJson(response, 200, { plans });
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

        // Authentication endpoints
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
          sendJson(
            response,
            200,
            { user: result.user },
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

        // Customer Portal endpoints
        if (pathname === "/api/portal/dashboard" && request.method === "GET") {
          const session = requireAuth(request, response);
          if (!session) return;
          sendJson(response, 200, getCustomerDashboard(db, session.user));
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

        // API Key endpoints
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

        // Billing & Checkout endpoints
        if (pathname === "/api/billing/checkout" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = await createCheckoutOrder(db, session.user, data, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : { checkout: result.checkout });
          return;
        }

        if (pathname === "/api/billing/verify" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const { orderId, paymentId, signature } = data;
          if (!verifyCheckoutSignature({ orderId, paymentId, signature })) {
            sendJson(response, 400, { error: "Invalid payment signature. Subscription not activated." });
            return;
          }
          const payment = db.prepare("SELECT user_id FROM payments WHERE gateway_order_id = ?").get(String(orderId || ""));
          if (!payment || (payment.user_id !== session.user.id && session.user.role !== "admin")) {
            sendJson(response, 404, { error: "Payment order not found." });
            return;
          }
          const result = activateSubscriptionFromVerifiedPayment(
            db,
            { orderId, paymentId, eventType: "checkout.signature_verified", verifiedViaWebhook: false },
            ip
          );
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        if (pathname === "/api/billing/cancel" && request.method === "POST") {
          const session = requireAuth(request, response);
          if (!session) return;
          const { data } = await readJsonBody(request);
          const result = cancelSubscription(db, session.user, data.subscriptionId, ip);
          sendJson(response, result.status, result.error ? { error: result.error } : result);
          return;
        }

        // Signed Payment Webhooks (Razorpay & Stripe)
        if (pathname === "/api/webhooks/razorpay" && request.method === "POST") {
          const rawBody = await readRawBody(request);
          if (!verifyWebhookSignature("razorpay", rawBody, request.headers)) {
            sendJson(response, 400, { error: "Invalid Razorpay webhook signature." });
            return;
          }
          const payload = JSON.parse(rawBody || "{}");
          const event = payload.event || "";
          const entity = payload.payload && payload.payload.payment && payload.payload.payment.entity;
          const refundEntity = payload.payload && payload.payload.refund && payload.payload.refund.entity;

          if (event === "payment.captured" && entity) {
            const result = activateSubscriptionFromVerifiedPayment(
              db,
              {
                orderId: entity.order_id,
                paymentId: entity.id,
                eventType: event,
                verifiedViaWebhook: true
              },
              ip
            );
            sendJson(response, result.status, result);
            return;
          }
          if (event === "payment.failed" && entity) {
            const result = handleFailedPayment(db, {
              orderId: entity.order_id,
              paymentId: entity.id,
              reason: entity.error_description || "Payment failed",
              eventType: event
            });
            sendJson(response, result.status, result);
            return;
          }
          if (event.startsWith("refund.") && refundEntity) {
            const result = handleRefundEvent(db, {
              paymentId: refundEntity.payment_id,
              refundStatus: event === "refund.processed" ? "processed" : "requested",
              eventType: event
            });
            sendJson(response, result.status, result);
            return;
          }

          sendJson(response, 200, { received: true, event });
          return;
        }

        if (pathname === "/api/webhooks/stripe" && request.method === "POST") {
          const rawBody = await readRawBody(request);
          if (!verifyWebhookSignature("stripe", rawBody, request.headers)) {
            sendJson(response, 400, { error: "Invalid Stripe webhook signature." });
            return;
          }
          const payload = JSON.parse(rawBody || "{}");
          const event = payload.type || "";
          const obj = payload.data && payload.data.object ? payload.data.object : {};

          if ((event === "checkout.session.completed" || event === "payment_intent.succeeded") && obj.metadata && obj.metadata.order_id) {
            const result = activateSubscriptionFromVerifiedPayment(
              db,
              {
                orderId: obj.metadata.order_id,
                paymentId: obj.id || `pi_${Date.now()}`,
                eventType: event,
                verifiedViaWebhook: true
              },
              ip
            );
            sendJson(response, result.status, result);
            return;
          }
          if (event === "payment_intent.payment_failed" && obj.metadata && obj.metadata.order_id) {
            const result = handleFailedPayment(db, {
              orderId: obj.metadata.order_id,
              paymentId: obj.id || "",
              reason: (obj.last_payment_error && obj.last_payment_error.message) || "Payment failed",
              eventType: event
            });
            sendJson(response, result.status, result);
            return;
          }
          if (event === "charge.refunded" && obj.payment_intent) {
            const result = handleRefundEvent(db, {
              paymentId: obj.payment_intent,
              refundStatus: "processed",
              eventType: event
            });
            sendJson(response, result.status, result);
            return;
          }

          sendJson(response, 200, { received: true, event });
          return;
        }

        // ArchonCoreX FastAPI Backend Integration Layer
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

          const userStatusMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/status$/);
          if (userStatusMatch && request.method === "POST") {
            const { data } = await readJsonBody(request);
            const result = setUserStatus(db, adminSession.user, userStatusMatch[1], data.status, ip);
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

          const refundMatch = pathname.match(/^\/api\/admin\/payments\/([^/]+)\/refund$/);
          if (refundMatch && request.method === "POST") {
            const result = handleRefundEvent(db, {
              paymentId: refundMatch[1],
              refundStatus: "processed",
              eventType: "admin.refund_processed"
            });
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

          sendJson(response, 404, { error: "Admin endpoint not found." });
          return;
        }

        sendJson(response, 404, { error: "API endpoint not found." });
        return;
      }

      // Static & Page Routes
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
    console.log(`DemoniX & ArchonCoreX SaaS running on 0.0.0.0:${port}`);
  });
}

module.exports = { server, securityHeaders, createApp };
