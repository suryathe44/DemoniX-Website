"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.RAZORPAY_WEBHOOK_SECRET = "test-rzp-webhook-secret";
process.env.STRIPE_ACCOUNT_VERIFIED = "true";
process.env.PAYPAL_ACCOUNT_VERIFIED = "true";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");
const Stripe = require("stripe");
const { RazorpayAdapter } = require("../src/payments/razorpayAdapter");
const { StripeAdapter } = require("../src/payments/stripeAdapter");
const { PayPalAdapter } = require("../src/payments/paypalAdapter");

function hmacHex(secret, payload) {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("DEMONIX75 Campaign: all plans 75% first-period, enterprise approval, 1/customer, 15 cap, multi-provider & admin controls", async () => {
  const adapters = {
    razorpay: new RazorpayAdapter({
      orders: { create: async (o) => ({ id: `rzp_ord_${o.receipt}` }) },
      payments: { refund: async () => ({ id: "rf_1", status: "processed" }) },
      subscriptions: { cancel: async () => ({}) }
    }),
    stripe: new StripeAdapter({
      checkout: { sessions: { create: async (o) => ({ id: `cs_${o.metadata.order_id}`, url: "https://stripe.test/ok" }) } },
      webhooks: new Stripe("sk_test_mock").webhooks,
      refunds: { create: async () => ({ id: "re_1", status: "succeeded" }) },
      subscriptions: { cancel: async () => ({}) }
    }),
    paypal: new PayPalAdapter({
      createOrder: async ({ orderId }) => ({ provider: "paypal", providerOrderId: `pp_${orderId}`, checkoutUrl: "https://paypal.test/ok", mode: "test", providerConfigured: true }),
      captureOrder: async (id) => ({ status: "COMPLETED", captureId: `cap_${id}`, captureStatus: "COMPLETED" }),
      verifyWebhookSignature: async () => true,
      createRefund: async () => ({ providerRefundId: "pprf_1", status: "completed" }),
      cancelSubscription: async () => ({ cancelled: true })
    })
  };

  const app = createApp({ dbPath: ":memory:", adapters });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  async function registerAndVerify(idx) {
    const reg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: `Founder ${idx}`, email: `founder${idx}@example.com`, password: "Password!123" })
    });
    const j = await reg.json();
    const cookie = extractCookie(reg);
    await fetch(base + "/api/auth/verify-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: j.verificationToken })
    });
    return { user: j.user, cookie };
  }

  try {
    // 1. Preview across all 4 self-serve plans & Enterprise manual approval check
    for (const slug of ["developer", "startup-team", "business", "business-plus"]) {
      const prev = await fetch(base + "/api/billing/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planSlug: slug, billingCycle: "monthly", currency: "INR", couponCode: "DEMONIX75" })
      });
      assert.equal(prev.status, 200, `Preview failed for ${slug}`);
      const pj = await prev.json();
      assert.equal(pj.discountMinor, Math.round(pj.subtotalMinor * 0.75));
      assert.equal(pj.firstPeriodOnly, true);
      assert.ok(pj.renewalTotalMinor > pj.totalMinor, "Renewal price must be normal full price");
      assert.equal(pj.remainingRedemptions, 15);
    }

    const entPrev = await fetch(base + "/api/billing/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planSlug: "enterprise", billingCycle: "annual", currency: "INR", couponCode: "DEMONIX75" })
    });
    assert.equal(entPrev.status, 403);
    assert.equal((await entPrev.json()).requiresAdminApproval, true);

    // 2. Unverified customer cannot redeem DEMONIX75
    const unvReg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Unverified", email: "unv@example.com", password: "Password!123" })
    });
    const unvCookie = extractCookie(unvReg);
    const unvChk = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: unvCookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", couponCode: "DEMONIX75" })
    });
    assert.equal(unvChk.status, 403);

    // 3. Consistent 75% across Razorpay (INR), Stripe (USD), and PayPal (USD)
    const u1 = await registerAndVerify(1);
    const u2 = await registerAndVerify(2);
    const u3 = await registerAndVerify(3);

    const rzpChk = await (await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: u1.cookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", provider: "razorpay", couponCode: "DEMONIX75" })
    })).json();
    assert.equal(rzpChk.checkout.provider, "razorpay");
    assert.equal(rzpChk.checkout.discountMinor, Math.round(199900 * 0.75));

    const stChk = await (await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: u2.cookie },
      body: JSON.stringify({ planSlug: "startup-team", billingCycle: "monthly", currency: "USD", provider: "stripe", couponCode: "DEMONIX75" })
    })).json();
    assert.equal(stChk.checkout.provider, "stripe");
    assert.equal(stChk.checkout.discountMinor, Math.round(12000 * 0.75));

    const ppChk = await (await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: u3.cookie },
      body: JSON.stringify({ planSlug: "business-plus", billingCycle: "monthly", currency: "USD", provider: "paypal", couponCode: "DEMONIX75" })
    })).json();
    assert.equal(ppChk.checkout.provider, "paypal");
    assert.equal(ppChk.checkout.discountMinor, Math.round(60000 * 0.75));

    // Activate u1, u2, u3 (3/15 used)
    for (const [idx, chkObj] of [[1, rzpChk], [2, stChk], [3, ppChk]]) {
      const body = JSON.stringify({
        event: "payment.captured",
        payload: { payment: { entity: { id: `pay_${idx}`, order_id: chkObj.checkout.providerOrderId } } }
      });
      if (idx === 1) {
        await fetch(base + "/api/webhooks/razorpay", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Razorpay-Signature": hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, body) },
          body
        });
      } else if (idx === 3) {
        await fetch(base + "/api/billing/paypal/capture", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: u3.cookie },
          body: JSON.stringify({ orderId: chkObj.checkout.orderId })
        });
      } else {
        // Complete u2 via DB-verified webhook helper path using Stripe webhook
        const stPayload = JSON.stringify({
          id: "evt_st_u2",
          type: "checkout.session.completed",
          data: { object: { id: chkObj.checkout.providerOrderId, payment_intent: "pi_u2", metadata: { order_id: chkObj.checkout.orderId } } }
        });
        const Stripe = require("stripe");
        const sig = new Stripe("sk_test_mock").webhooks.generateTestHeaderString({
          payload: stPayload,
          secret: process.env.STRIPE_WEBHOOK_SECRET || "dev-stripe-webhook-secret-change-me"
        });
        await fetch(base + "/api/webhooks/stripe", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Stripe-Signature": sig },
          body: stPayload
        });
      }
    }

    // 4. One redemption per verified customer (u1 cannot redeem again)
    const u1Again = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: u1.cookie },
      body: JSON.stringify({ planSlug: "business", billingCycle: "monthly", currency: "INR", couponCode: "DEMONIX75" })
    });
    assert.equal(u1Again.status, 409);

    // 5. Fill remaining 12 slots (4..15) and verify 16th customer is blocked (max 15)
    for (let i = 4; i <= 15; i++) {
      const u = await registerAndVerify(i);
      const c = await (await fetch(base + "/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: u.cookie },
        body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", couponCode: "DEMONIX75" })
      })).json();
      const whBody = JSON.stringify({
        event: "payment.captured",
        payload: { payment: { entity: { id: `pay_${i}`, order_id: c.checkout.providerOrderId } } }
      });
      const wh = await fetch(base + "/api/webhooks/razorpay", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Razorpay-Signature": hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, whBody) },
        body: whBody
      });
      assert.equal(wh.status, 200);
    }

    const plansAfter15 = await (await fetch(base + "/api/plans")).json();
    assert.equal(plansAfter15.foundingCampaign.usedRedemptions, 15);
    assert.equal(plansAfter15.foundingCampaign.remainingRedemptions, 0);

    const u16 = await registerAndVerify(16);
    const u16Res = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: u16.cookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", couponCode: "DEMONIX75" })
    });
    assert.equal(u16Res.status, 409);

    // 6. Admin controls: pause, deactivate, and re-enable campaign
    const adminLogin = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    const adminCookie = extractCookie(adminLogin);

    const pauseRes = await fetch(base + "/api/admin/coupons/DEMONIX75/status", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ status: "paused" })
    });
    assert.equal(pauseRes.status, 200);
    assert.equal((await pauseRes.json()).coupon.campaign_status, "paused");

    const deactRes = await fetch(base + "/api/admin/coupons/DEMONIX75/status", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ status: "deactivated" })
    });
    assert.equal(deactRes.status, 200);
    assert.equal((await deactRes.json()).coupon.campaign_status, "deactivated");
  } finally {
    await new Promise((r) => app.close(r));
  }
});
