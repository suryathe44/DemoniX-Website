"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Stripe = require("stripe");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.RAZORPAY_WEBHOOK_SECRET = "test-rzp-webhook-secret";
process.env.RAZORPAY_KEY_SECRET = "";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_stripe_secret";
process.env.STRIPE_ACCOUNT_VERIFIED = "true";
process.env.ARCHON_INTEGRATION_SECRET = "test-archon-integration-secret";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");
const { RazorpayAdapter } = require("../src/payments/razorpayAdapter");
const { StripeAdapter } = require("../src/payments/stripeAdapter");
const { selectPaymentProvider } = require("../src/payments/router");

function hmacHex(secret, payload) {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("Unified Billing: Razorpay + Stripe adapters, Smart Router, idempotent webhooks, out-of-order, PDF invoices & refunds", async () => {
  // Mocked SDK clients (no real charges ever performed)
  const mockRzpClient = {
    orders: { create: async (opts) => ({ id: `order_mock_${opts.receipt}` }) },
    payments: { refund: async (pid) => ({ id: `rfnd_mock_${pid}`, status: "processed" }) },
    subscriptions: { cancel: async () => ({ status: "cancelled" }) }
  };
  const mockStripeClient = {
    checkout: {
      sessions: {
        create: async (opts) => ({
          id: `cs_mock_${opts.metadata.order_id}`,
          url: `https://checkout.stripe.test/pay/${opts.metadata.order_id}`
        })
      }
    },
    webhooks: new Stripe("sk_test_mock").webhooks,
    refunds: { create: async (opts) => ({ id: `re_mock_${opts.payment_intent}`, status: "succeeded" }) },
    subscriptions: { cancel: async () => ({ status: "canceled" }) }
  };

  const adapters = {
    razorpay: new RazorpayAdapter(mockRzpClient),
    stripe: new StripeAdapter(mockStripeClient)
  };

  const app = createApp({ dbPath: ":memory:", adapters });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  try {
    // 1. Smart Payment Router rules
    const inrRoute = selectPaymentProvider(app.db, { currency: "INR", country: "IN" });
    assert.equal(inrRoute.provider, "razorpay");

    const usdRoute = selectPaymentProvider(app.db, { currency: "USD", country: "US" });
    assert.equal(usdRoute.provider, "stripe");

    const badCurrency = selectPaymentProvider(app.db, { currency: "JPY", country: "JP" });
    assert.equal(badCurrency.status, 400);

    // 2. Register Indian customer & create idempotent Razorpay checkout with PILOT20 coupon
    const regIn = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Aarav", email: "aarav@india.example", password: "Password!123" })
    });
    assert.equal(regIn.status, 201);
    const inCookie = extractCookie(regIn);

    const idemKey = "idem_india_001";
    const chk1 = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: inCookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", couponCode: "PILOT20", idempotencyKey: idemKey })
    });
    assert.equal(chk1.status, 201);
    const chk1Json = await chk1.json();
    assert.equal(chk1Json.checkout.provider, "razorpay");
    assert.equal(chk1Json.checkout.subtotalMinor, 199900);
    assert.equal(chk1Json.checkout.discountMinor, 39980); // 20% off

    // Duplicate checkout with same idempotencyKey returns existing order without creating a second one
    const chk2 = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: inCookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", couponCode: "PILOT20", idempotencyKey: idemKey })
    });
    assert.equal(chk2.status, 200);
    const chk2Json = await chk2.json();
    assert.equal(chk2Json.idempotent, true);
    assert.equal(chk2Json.checkout.orderId, chk1Json.checkout.orderId);

    // 3. Concurrent + Duplicate Razorpay webhook delivery & out-of-order protection
    const rzpBody = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_mock_in_1", order_id: chk1Json.checkout.providerOrderId } } }
    });
    const rzpSig = hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, rzpBody);

    const [whA, whB] = await Promise.all([
      fetch(base + "/api/webhooks/razorpay", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Razorpay-Signature": rzpSig, "x-razorpay-event-id": "evt_rzp_1" },
        body: rzpBody
      }),
      fetch(base + "/api/webhooks/razorpay", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Razorpay-Signature": rzpSig, "x-razorpay-event-id": "evt_rzp_1" },
        body: rzpBody
      })
    ]);
    assert.equal(whA.status, 200);
    assert.equal(whB.status, 200);
    const whAJson = await whA.json();
    const whBJson = await whB.json();
    assert.ok(whAJson.duplicate || whBJson.duplicate, "One concurrent duplicate delivery must be deduplicated");

    // Out-of-order payment.failed must NOT downgrade an already paid order
    const failBody = JSON.stringify({
      event: "payment.failed",
      payload: { payment: { entity: { id: "pay_mock_in_1", order_id: chk1Json.checkout.providerOrderId, error_description: "Late retry" } } }
    });
    const lateFail = await fetch(base + "/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, failBody),
        "x-razorpay-event-id": "evt_rzp_late_fail"
      },
      body: failBody
    });
    assert.equal(lateFail.status, 200);
    const dashAfterFail = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: inCookie } })).json();
    assert.equal(dashAfterFail.subscription.status, "active");

    // 4. Downloadable PDF Invoice check
    const invId = dashAfterFail.invoices[0].id;
    const pdfRes = await fetch(base + `/api/invoices/${invId}/pdf`, { headers: { Cookie: inCookie } });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get("content-type"), "application/pdf");
    const pdfText = Buffer.from(await pdfRes.arrayBuffer()).toString("utf8");
    assert.ok(pdfText.startsWith("%PDF-1.4"));
    assert.ok(pdfText.includes(dashAfterFail.invoices[0].invoice_number));

    // 5. Subscription Upgrade with Proration
    const upgRes = await fetch(base + "/api/billing/change-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: inCookie },
      body: JSON.stringify({ subscriptionId: dashAfterFail.subscription.id, targetPlanSlug: "startup-team" })
    });
    assert.equal(upgRes.status, 200);
    const upgJson = await upgRes.json();
    assert.equal(upgJson.direction, "upgrade");
    assert.ok(upgJson.prorationDeltaMinor > 0);

    // 6. International customer checkout via Stripe + signed Stripe webhook
    const regUs = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Elena", email: "elena@us.example", password: "Password!123" })
    });
    const usCookie = extractCookie(regUs);
    await fetch(base + "/api/portal/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: usCookie },
      body: JSON.stringify({ name: "Elena", country: "US", preferred_currency: "USD" })
    });

    const stripeChk = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: usCookie },
      body: JSON.stringify({ planSlug: "startup-team", billingCycle: "annual", currency: "USD" })
    });
    assert.equal(stripeChk.status, 201);
    const stripeChkJson = await stripeChk.json();
    assert.equal(stripeChkJson.checkout.provider, "stripe");
    assert.ok(stripeChkJson.checkout.checkoutUrl.includes("checkout.stripe.test"));

    const stripeEventPayload = JSON.stringify({
      id: "evt_stripe_100",
      type: "checkout.session.completed",
      data: {
        object: {
          id: stripeChkJson.checkout.providerOrderId,
          payment_intent: "pi_mock_us_100",
          metadata: { order_id: stripeChkJson.checkout.orderId }
        }
      }
    });
    const stripeSig = new Stripe("sk_test_mock").webhooks.generateTestHeaderString({
      payload: stripeEventPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET
    });

    // Reject invalid Stripe signature
    const badStripeWh = await fetch(base + "/api/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": "t=123,v1=invalid" },
      body: stripeEventPayload
    });
    assert.equal(badStripeWh.status, 400);

    // Accept valid Stripe signature
    const goodStripeWh = await fetch(base + "/api/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": stripeSig },
      body: stripeEventPayload
    });
    assert.equal(goodStripeWh.status, 200);
    const stripeWhJson = await goodStripeWh.json();
    assert.equal(stripeWhJson.activated, true);

    // 7. Customer refund request -> Admin approval -> provider refund -> entitlement revoked
    const usDash = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: usCookie } })).json();
    const txId = usDash.transactions[0].id;
    const reqRef = await fetch(base + "/api/billing/refund-request", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: usCookie },
      body: JSON.stringify({ transactionId: txId, reason: "Testing refund workflow" })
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
    const appRefJson = await appRef.json();
    assert.equal(appRefJson.refund.status, "completed");

    // Verify customer subscription is now cancelled and entitlement is expired
    const usDashAfter = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: usCookie } })).json();
    assert.equal(usDashAfter.subscription.status, "cancelled");
    assert.equal(usDashAfter.entitlement.status, "expired");
  } finally {
    await new Promise((r) => app.close(r));
  }
});
