"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.PAYPAL_ACCOUNT_VERIFIED = "true";
process.env.PAYPAL_WEBHOOK_ID = "WH-TEST-PAYPAL";
process.env.ARCHON_INTEGRATION_SECRET = "test-archon-integration-secret";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");
const { RazorpayAdapter } = require("../src/payments/razorpayAdapter");
const { StripeAdapter } = require("../src/payments/stripeAdapter");
const { PayPalAdapter } = require("../src/payments/paypalAdapter");

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("PayPal Billing: sandbox checkout, capture, webhook security, duplicates, refund, cancellation & license activation", async () => {
  let captureCalled = 0;
  let cancelCalled = 0;
  const mockPaypalClient = {
    createOrder: async ({ orderId }) => ({
      provider: "paypal",
      providerOrderId: `PAYID_MOCK_${orderId}`,
      checkoutUrl: `https://www.sandbox.paypal.com/checkoutnow?token=PAYID_MOCK_${orderId}`,
      keyId: "",
      mode: "test",
      providerConfigured: true
    }),
    captureOrder: async (ppOrderId) => {
      captureCalled += 1;
      return { status: "COMPLETED", captureId: `CAP_${ppOrderId}`, captureStatus: "COMPLETED" };
    },
    verifyWebhookSignature: async (_raw, headers) => headers["paypal-transmission-sig"] === "valid-paypal-sig",
    createRefund: async ({ providerPaymentId }) => ({
      providerRefundId: `PP_RFND_${providerPaymentId}`,
      status: "completed",
      providerConfigured: true
    }),
    cancelSubscription: async () => {
      cancelCalled += 1;
      return { cancelled: true, providerConfigured: true };
    }
  };

  const adapters = {
    razorpay: new RazorpayAdapter(),
    stripe: new StripeAdapter(),
    paypal: new PayPalAdapter(mockPaypalClient)
  };

  const app = createApp({ dbPath: ":memory:", adapters });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  try {
    // 1. Register international customer
    const reg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Liam", email: "liam@uk.example", password: "Password!123" })
    });
    assert.equal(reg.status, 201);
    const cookie = extractCookie(reg);

    // 2. Currency compatibility: PayPal rejects INR when only USD/EUR/GBP are configured
    const badCur = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", provider: "paypal" })
    });
    assert.equal(badCur.status, 400);

    // 3. PayPal sandbox checkout in USD succeeds and leaves subscription pending
    const chk = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "USD", provider: "paypal" })
    });
    assert.equal(chk.status, 201);
    const { checkout } = await chk.json();
    assert.equal(checkout.provider, "paypal");
    assert.ok(checkout.checkoutUrl.includes("sandbox.paypal.com"));

    // 4. Server-side capture activates subscription, invoice & entitlement
    const capRes = await fetch(base + "/api/billing/paypal/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ orderId: checkout.orderId })
    });
    assert.equal(capRes.status, 200);
    assert.equal(captureCalled, 1);
    const capJson = await capRes.json();
    assert.equal(capJson.activated, true);
    assert.equal(capJson.invoice.provider, "paypal");

    // 5. License / API key activation works after verified PayPal payment
    const keyRes = await fetch(base + "/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "paypal-agent", role: "agent" })
    });
    assert.equal(keyRes.status, 201);
    const { rawSecret } = await keyRes.json();

    const verifyRes = await fetch(base + "/api/integration/archon/verify-key", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Integration-Secret": process.env.ARCHON_INTEGRATION_SECRET
      },
      body: JSON.stringify({ apiKey: rawSecret, consume: true })
    });
    assert.equal(verifyRes.status, 200);
    assert.equal((await verifyRes.json()).valid, true);

    // 6. PayPal Webhook Security: reject invalid signature, deduplicate valid duplicate events
    const ppHeaders = {
      "Content-Type": "application/json",
      "paypal-transmission-id": "tx-1",
      "paypal-transmission-time": "2026-12-13T19:00:00Z",
      "paypal-cert-url": "https://api.sandbox.paypal.com/cert.pem",
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-transmission-sig": "invalid-sig"
    };
    const ppEventBody = JSON.stringify({
      id: "WH-EVT-PP-1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: `CAP_${checkout.providerOrderId}`,
        custom_id: checkout.orderId
      }
    });

    const badWh = await fetch(base + "/api/webhooks/paypal", {
      method: "POST",
      headers: ppHeaders,
      body: ppEventBody
    });
    assert.equal(badWh.status, 400);

    const goodHeaders = { ...ppHeaders, "paypal-transmission-sig": "valid-paypal-sig" };
    const goodWh1 = await fetch(base + "/api/webhooks/paypal", {
      method: "POST",
      headers: goodHeaders,
      body: ppEventBody
    });
    assert.equal(goodWh1.status, 200);

    const goodWh2 = await fetch(base + "/api/webhooks/paypal", {
      method: "POST",
      headers: goodHeaders,
      body: ppEventBody
    });
    assert.equal(goodWh2.status, 200);
    assert.equal((await goodWh2.json()).duplicate, true);

    // 7. Subscription cancellation calls PayPal adapter
    const dash1 = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: cookie } })).json();
    const cancelRes = await fetch(base + "/api/billing/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ subscriptionId: dash1.subscription.id })
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelCalled, 1);

    // 8. Refund lifecycle via Admin approval
    const txId = dash1.transactions[0].id;
    const reqRef = await fetch(base + "/api/billing/refund-request", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ transactionId: txId, reason: "PayPal refund test" })
    });
    assert.equal(reqRef.status, 201);
    const { refund } = await reqRef.json();

    const adminLogin = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    const adminCookie = extractCookie(adminLogin);

    const appRef = await fetch(base + `/api/admin/refunds/${refund.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ action: "approve" })
    });
    assert.equal(appRef.status, 200);
    assert.equal((await appRef.json()).refund.status, "completed");
  } finally {
    await new Promise((r) => app.close(r));
  }
});
