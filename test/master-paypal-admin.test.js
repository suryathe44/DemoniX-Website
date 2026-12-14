"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.ADMIN_EMAIL = "chauhansurya949@gmail.com";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";
process.env.PAYPAL_MODE = "sandbox";
process.env.PAYPAL_ACCOUNT_VERIFIED = "true";
process.env.PAYPAL_BUSINESS_EMAIL = "merchant@demonix.site";

const { createApp } = require("../server");
const { PayPalAdapter } = require("../src/payments/paypalAdapter");

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("Master PayPal & Admin: admin alerts, expiry emails, subscription controls & customer activity", async () => {
  const mockPaypalClient = {
    createOrder: async ({ orderId }) => ({
      provider: "paypal",
      providerOrderId: `PP_BIZ_${orderId}`,
      checkoutUrl: `https://www.sandbox.paypal.com/checkoutnow?token=PP_BIZ_${orderId}`,
      mode: "test",
      providerConfigured: true
    }),
    captureOrder: async (ppId) => ({ status: "COMPLETED", captureId: `CAP_${ppId}`, captureStatus: "COMPLETED" }),
    verifyWebhookSignature: async () => true,
    createRefund: async () => ({ providerRefundId: "RF_1", status: "completed" }),
    cancelSubscription: async () => ({ cancelled: true })
  };

  const app = createApp({
    dbPath: ":memory:",
    adapters: {
      ...require("../src/billing").defaultAdapters,
      paypal: new PayPalAdapter(mockPaypalClient)
    }
  });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  try {
    // 1. New customer registration triggers admin alert to chauhansurya949@gmail.com
    const reg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Intl Buyer", email: "intl@buyer.example", password: "Password!123" })
    });
    assert.equal(reg.status, 201);
    const { user } = await reg.json();
    const custCookie = extractCookie(reg);

    // 2. PayPal checkout + capture triggers payment_verified_and_activated admin alert
    const chk = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custCookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "USD", provider: "paypal" })
    });
    assert.equal(chk.status, 201);
    const { checkout } = await chk.json();

    const cap = await fetch(base + "/api/billing/paypal/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custCookie },
      body: JSON.stringify({ orderId: checkout.orderId })
    });
    assert.equal(cap.status, 200);
    const { subscription } = await cap.json();

    // 3. Ordinary customer cannot access admin subscription controls (403)
    const custAdminTry = await fetch(base + `/api/admin/subscriptions/${subscription.id}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custCookie },
      body: JSON.stringify({ status: "suspended" })
    });
    assert.equal(custAdminTry.status, 403);

    // 4. Admin logs in, suspends & re-activates subscription, changes plan & views customer activity
    const admLogin = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    assert.equal(admLogin.status, 200);
    const admCookie = extractCookie(admLogin);

    const susp = await fetch(base + `/api/admin/subscriptions/${subscription.id}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admCookie },
      body: JSON.stringify({ status: "suspended" })
    });
    assert.equal(susp.status, 200);
    assert.equal((await susp.json()).subscription.status, "suspended");

    const react = await fetch(base + `/api/admin/subscriptions/${subscription.id}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admCookie },
      body: JSON.stringify({ status: "active" })
    });
    assert.equal(react.status, 200);
    assert.equal((await react.json()).subscription.status, "active");

    const chgPlan = await fetch(base + `/api/admin/subscriptions/${subscription.id}/change-plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admCookie },
      body: JSON.stringify({ targetPlanSlug: "startup-team" })
    });
    assert.equal(chgPlan.status, 200);
    assert.equal((await chgPlan.json()).subscription.plan_id, "plan_startup_team");

    const actRes = await fetch(base + `/api/admin/customers/${user.id}/activity`, {
      headers: { Cookie: admCookie }
    });
    assert.equal(actRes.status, 200);
    const actJson = await actRes.json();
    assert.equal(actJson.orders.length, 1);

    // 5. Force expiry -> triggers customer + admin subscription_expired notifications
    app.db.prepare("UPDATE subscriptions SET current_period_end = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(subscription.id);
    const dashExp = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: custCookie } })).json();
    assert.equal(dashExp.subscription.status, "expired");

    const emails = app.db.prepare("SELECT to_email, template_key FROM email_notifications").all();
    assert.ok(emails.some((e) => e.to_email === "chauhansurya949@gmail.com" && e.template_key === "admin_new_customer_registered"));
    assert.ok(emails.some((e) => e.to_email === "chauhansurya949@gmail.com" && e.template_key === "admin_payment_verified_and_activated"));
    assert.ok(emails.some((e) => e.to_email === "chauhansurya949@gmail.com" && e.template_key === "admin_subscription_expired"));
    assert.ok(emails.some((e) => e.to_email === "intl@buyer.example" && e.template_key === "subscription_expired"));
  } finally {
    await new Promise((r) => app.close(r));
  }
});
