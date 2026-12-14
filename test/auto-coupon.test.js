"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.RAZORPAY_WEBHOOK_SECRET = "test-rzp-webhook-secret";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");
const { RazorpayAdapter } = require("../src/payments/razorpayAdapter");

function hmacHex(secret, payload) {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("Automatic DEMONIX75: auto-apply without code, failed/duplicate safety, 15-cap race, offer-ended & admin config", async () => {
  const adapters = {
    razorpay: new RazorpayAdapter({
      orders: { create: async (o) => ({ id: `rzp_auto_${o.receipt}` }) },
      payments: { refund: async () => ({ id: "rf_1", status: "processed" }) },
      subscriptions: { cancel: async () => ({}) }
    })
  };

  const app = createApp({ dbPath: ":memory:", adapters, authLimit: 200 });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  async function regVerify(idx) {
    const reg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: `Auto ${idx}`, email: `auto${idx}@example.com`, password: "Password!123" })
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
    // 1. Preview automatically applies DEMONIX75 with NO couponCode passed
    const prev = await (await fetch(base + "/api/billing/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR" })
    })).json();
    assert.equal(prev.autoApplied, true);
    assert.equal(prev.appliedCouponCode, "DEMONIX75");
    assert.equal(prev.discountPercent, 75);
    assert.equal(prev.discountMinor, Math.round(prev.subtotalMinor * 0.75));
    assert.ok(prev.renewalTotalMinor > prev.totalMinor);

    // 2. Checkout without couponCode auto-applies for verified customer; failed payment does NOT consume a slot
    const uFail = await regVerify(0);
    const chkFail = await (await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: uFail.cookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR" })
    })).json();
    assert.equal(chkFail.checkout.autoApplied, true);

    const failBody = JSON.stringify({
      event: "payment.failed",
      payload: { payment: { entity: { id: "pay_fail_0", order_id: chkFail.checkout.providerOrderId, error_description: "Declined" } } }
    });
    await fetch(base + "/api/webhooks/razorpay", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Razorpay-Signature": hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, failBody) },
      body: failBody
    });
    const plansAfterFail = await (await fetch(base + "/api/plans")).json();
    assert.equal(plansAfterFail.foundingCampaign.usedRedemptions, 0);

    // 3. Complete 14 redemptions + duplicate webhook on #1 does not double-count
    for (let i = 1; i <= 14; i++) {
      const u = await regVerify(i);
      const chk = await (await fetch(base + "/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: u.cookie },
        body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR" })
      })).json();
      assert.equal(chk.checkout.autoApplied, true);

      const whBody = JSON.stringify({
        event: "payment.captured",
        payload: { payment: { entity: { id: `pay_auto_${i}`, order_id: chk.checkout.providerOrderId } } }
      });
      const sig = hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, whBody);
      await fetch(base + "/api/webhooks/razorpay", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Razorpay-Signature": sig, "x-razorpay-event-id": `evt_auto_${i}` },
        body: whBody
      });
      if (i === 1) {
        const dup = await fetch(base + "/api/webhooks/razorpay", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Razorpay-Signature": sig, "x-razorpay-event-id": `evt_auto_${i}` },
          body: whBody
        });
        assert.equal((await dup.json()).duplicate, true);
      }
    }

    // 4. Race condition test: 2 customers checkout for the 15th slot and race webhooks concurrently
    const u15 = await regVerify(15);
    const u16 = await regVerify(16);
    const [c15, c16] = await Promise.all([
      fetch(base + "/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: u15.cookie },
        body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR" })
      }).then((r) => r.json()),
      fetch(base + "/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: u16.cookie },
        body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR" })
      }).then((r) => r.json())
    ]);

    const wh15 = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_15", order_id: c15.checkout.providerOrderId } } } });
    const wh16 = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_16", order_id: c16.checkout.providerOrderId } } } });

    await Promise.all([
      fetch(base + "/api/webhooks/razorpay", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Razorpay-Signature": hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, wh15) },
        body: wh15
      }),
      fetch(base + "/api/webhooks/razorpay", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Razorpay-Signature": hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, wh16) },
        body: wh16
      })
    ]);

    const plansAfterRace = await (await fetch(base + "/api/plans")).json();
    assert.equal(plansAfterRace.foundingCampaign.usedRedemptions, 15);
    assert.equal(plansAfterRace.foundingCampaign.remainingRedemptions, 0);
    assert.equal(plansAfterRace.foundingCampaign.offerEnded, true);

    // 5. After 15/15 used, preview shows "This launch offer has ended." and checkout uses normal price
    const endedPrev = await (await fetch(base + "/api/billing/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR" })
    })).json();
    assert.equal(endedPrev.offerEnded, true);
    assert.equal(endedPrev.offerMessage, "This launch offer has ended.");
    assert.equal(endedPrev.discountMinor, 0);

    const u17 = await regVerify(17);
    const normalChk = await (await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: u17.cookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR" })
    })).json();
    assert.equal(normalChk.checkout.autoApplied, false);
    assert.equal(normalChk.checkout.discountMinor, 0);

    // 6. Admin eligible plans config & Enterprise manual discount approval
    const entRes = await (await fetch(base + "/api/enterprise/leads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Ent Lead", email: "ent@corp.example", company: "Corp Ltd", inquiry_type: "custom_pricing", message: "Requesting DEMONIX75 on Enterprise" })
    })).json();

    const admLogin = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    const admCookie = extractCookie(admLogin);

    const updPlans = await fetch(base + "/api/admin/coupons/DEMONIX75/eligible-plans", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: admCookie },
      body: JSON.stringify({ eligiblePlans: ["developer", "startup-team"] })
    });
    assert.equal(updPlans.status, 200);

    const appEnt = await fetch(base + `/api/admin/enterprise/${entRes.lead.id}/approve-discount`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admCookie },
      body: "{}"
    });
    assert.equal(appEnt.status, 200);
    assert.equal((await appEnt.json()).lead.discount_approved, 1);
  } finally {
    await new Promise((r) => app.close(r));
  }
});
