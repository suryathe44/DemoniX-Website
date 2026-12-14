"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.RAZORPAY_WEBHOOK_SECRET = "test-rzp-webhook-secret";
process.env.RAZORPAY_KEY_SECRET = "";
process.env.ARCHON_INTEGRATION_SECRET = "test-archon-integration-secret";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");

function hmacHex(secret, payload) {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  if (!raw) return "";
  return raw.split(";")[0];
}

test("End-to-end SaaS lifecycle: auth, RBAC, checkout, signed webhook, API keys, quota, expiration & admin", async () => {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  try {
    // 1. All new SaaS pages serve 200 with strict CSP
    for (const page of ["/archoncorex", "/features", "/docs", "/pricing", "/portal", "/admin", "/enterprise", "/changelog"]) {
      const res = await fetch(base + page);
      assert.equal(res.status, 200, `${page} should return 200`);
      assert.ok(res.headers.get("content-security-policy").includes("default-src 'self'"));
    }

    // 2. Customer registration, email verification & login
    const regRes = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Pilot Customer",
        company: "CyberTest Labs",
        email: "pilot@cybertest.example",
        password: "PilotPassword!123"
      })
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    assert.equal(regJson.user.role, "customer");
    assert.ok(regJson.verificationToken);
    const customerCookie = extractCookie(regRes);
    assert.ok(customerCookie.includes("demonix_session="));

    const verifyEmailRes = await fetch(base + "/api/auth/verify-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: regJson.verificationToken })
    });
    assert.equal(verifyEmailRes.status, 200);

    // 3. Role-based access: ordinary customer & unauthenticated blocked from /api/admin/*
    const unauthAdmin = await fetch(base + "/api/admin/overview");
    assert.equal(unauthAdmin.status, 401);

    const custAdmin = await fetch(base + "/api/admin/overview", {
      headers: { Cookie: customerCookie }
    });
    assert.equal(custAdmin.status, 403);

    // 4. Cannot issue API key before active subscription
    const preKeyRes = await fetch(base + "/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: customerCookie },
      body: JSON.stringify({ name: "early-key", role: "agent" })
    });
    assert.equal(preKeyRes.status, 403);

    // 5. Checkout in sandbox mode creates pending_payment order (NOT active!)
    const checkoutRes = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: customerCookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly" })
    });
    assert.equal(checkoutRes.status, 201);
    const { checkout } = await checkoutRes.json();
    assert.equal(checkout.autoApplied, true);
    assert.equal(checkout.appliedCouponCode, "DEMONIX75");
    assert.equal(checkout.subtotalMinor, 199900);
    assert.equal(checkout.discountMinor, 149925);
    assert.equal(checkout.taxMinor, 8996);
    assert.equal(checkout.amountInr, 590);
    assert.equal(checkout.mode, "test");

    // Verify subscription is still pending
    const dashBefore = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: customerCookie } })).json();
    assert.equal(dashBefore.subscription.status, "pending");

    // 6. Webhook verification: reject invalid signature, accept valid HMAC-SHA256 webhook
    const webhookBody = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_sbx_1001",
            order_id: checkout.providerOrderId
          }
        }
      }
    });

    const badWebhook = await fetch(base + "/api/webhooks/razorpay", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Razorpay-Signature": "deadbeef" },
      body: webhookBody
    });
    assert.equal(badWebhook.status, 400);

    const goodWebhook = await fetch(base + "/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, webhookBody)
      },
      body: webhookBody
    });
    assert.equal(goodWebhook.status, 200);
    const webhookJson = await goodWebhook.json();
    assert.equal(webhookJson.activated, true);
    assert.ok(webhookJson.invoice.invoice_number.startsWith("DX-"));

    // 7. API Key creation, one-time secret, ArchonCoreX integration verification & usage metering
    const keyRes = await fetch(base + "/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: customerCookie },
      body: JSON.stringify({ name: "bionic-qwen3", role: "agent" })
    });
    assert.equal(keyRes.status, 201);
    const keyJson = await keyRes.json();
    assert.ok(keyJson.rawSecret.startsWith("arch_agt_"));

    // Integration endpoint rejects missing/wrong secret
    const badInteg = await fetch(base + "/api/integration/archon/verify-key", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Integration-Secret": "wrong" },
      body: JSON.stringify({ apiKey: keyJson.rawSecret, consume: true })
    });
    assert.equal(badInteg.status, 401);

    // Valid integration check consumes 1 call
    const goodInteg = await fetch(base + "/api/integration/archon/verify-key", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Integration-Secret": process.env.ARCHON_INTEGRATION_SECRET
      },
      body: JSON.stringify({ apiKey: keyJson.rawSecret, consume: true, endpoint: "/v1/local-ai/chat" })
    });
    assert.equal(goodInteg.status, 200);
    const integJson = await goodInteg.json();
    assert.equal(integJson.valid, true);
    assert.equal(integJson.usage_count, 1);

    // 8. Admin login, plan quota update (test usage limit 429), and enterprise lead visibility
    const entRes = await fetch(base + "/api/enterprise/leads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "CTO User",
        email: "cto@enterprise.example",
        company: "Enterprise Corp",
        inquiry_type: "security_questionnaire",
        message: "We need 200 agents on private VPC with custom DLP."
      })
    });
    assert.equal(entRes.status, 201);

    const adminLogin = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookie(adminLogin);

    const overviewRes = await fetch(base + "/api/admin/overview", { headers: { Cookie: adminCookie } });
    assert.equal(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.ok(overview.enterpriseLeads.some((l) => l.company === "Enterprise Corp"));

    // Lower developer plan quota to 1 so next call hits 429 usage limit
    const lowerQuotaRes = await fetch(base + "/api/admin/plans/plan_developer", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ api_limit_monthly: 1 })
    });
    assert.equal(lowerQuotaRes.status, 200);

    const overQuotaRes = await fetch(base + "/api/integration/archon/verify-key", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Integration-Secret": process.env.ARCHON_INTEGRATION_SECRET
      },
      body: JSON.stringify({ apiKey: keyJson.rawSecret, consume: true })
    });
    assert.equal(overQuotaRes.status, 429);

    // 9. API key revocation blocks subsequent verification
    const revokeRes = await fetch(base + `/api/keys/${keyJson.apiKey.id}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: customerCookie },
      body: JSON.stringify({ reason: "Rotation test" })
    });
    assert.equal(revokeRes.status, 200);

    const afterRevoke = await fetch(base + "/api/integration/archon/verify-key", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Integration-Secret": process.env.ARCHON_INTEGRATION_SECRET
      },
      body: JSON.stringify({ apiKey: keyJson.rawSecret })
    });
    assert.equal(afterRevoke.status, 403);

    // 10. Subscription expiration blocks access
    app.db.prepare("UPDATE subscriptions SET current_period_end = ? WHERE user_id = ?")
      .run("2020-01-01T00:00:00.000Z", regJson.user.id);
    const dashExpired = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: customerCookie } })).json();
    assert.equal(dashExpired.subscription.status, "expired");
  } finally {
    await new Promise((r) => app.close(r));
  }
});
