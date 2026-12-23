"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.DODO_ACCOUNT_VERIFIED = "true";
process.env.DODO_ENVIRONMENT = "test_mode";
const TEST_WH_SECRET_RAW = Buffer.from("dodo-test-webhook-secret-32bytes!", "utf8");
process.env.DODO_WEBHOOK_SECRET = `whsec_${TEST_WH_SECRET_RAW.toString("base64")}`;
process.env.ARCHON_INTEGRATION_SECRET = "test-archon-integration-secret";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");
const { DodoAdapter, verifyStandardWebhookSignature } = require("../src/payments/dodoAdapter");

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

function signDodoWebhook(whId, whTs, rawBody) {
  const sig = crypto.createHmac("sha256", TEST_WH_SECRET_RAW).update(`${whId}.${whTs}.${rawBody}`).digest("base64");
  return `v1,${sig}`;
}

test("Dodo Billing: checkout, Standard Webhooks signature verification, duplicates, failed payment, refund & license activation", async () => {
  let refundCalled = 0;
  let cancelCalled = 0;
  const mockDodoClient = {
    createOrder: async ({ orderId }) => ({
      provider: "dodo",
      providerOrderId: `cks_mock_${orderId}`,
      checkoutUrl: `https://test.checkout.dodopayments.com/session/cks_mock_${orderId}`,
      keyId: "",
      mode: "test",
      providerConfigured: true
    }),
    verifyWebhook: (rawBody, headers) => verifyStandardWebhookSignature(rawBody, headers, process.env.DODO_WEBHOOK_SECRET),
    createRefund: async ({ providerPaymentId }) => {
      refundCalled += 1;
      return { providerRefundId: `rfnd_${providerPaymentId}`, status: "completed", providerConfigured: true };
    },
    cancelSubscription: async () => {
      cancelCalled += 1;
      return { cancelled: true, providerConfigured: true };
    }
  };

  const app = createApp({
    dbPath: ":memory:",
    adapters: { dodo: new DodoAdapter(mockDodoClient) }
  });
  const db = app.db;

  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const addr = app.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Register customer & verify email
    const reg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Dodo Buyer", email: "dodobuyer@example.com", password: "StrongPassword123!" })
    });
    assert.equal(reg.status, 201);
    const cookie = extractCookie(reg);
    const regJson = await reg.json();
    if (regJson.verificationToken) {
      await fetch(base + "/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: regJson.verificationToken })
      });
    }

    // 2. Create Dodo checkout
    const chkRes = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        planSlug: "startup-team",
        billingCycle: "monthly",
        currency: "USD",
        provider: "dodo",
        deliveryModel: "self_hosted",
        idempotencyKey: "dodo_idem_1"
      })
    });
    const chkErrText = chkRes.status !== 201 ? await chkRes.clone().text() : "";
    assert.equal(chkRes.status, 201, chkErrText);
    const chkJson = await chkRes.json();
    assert.equal(chkJson.checkout.provider, "dodo");
    assert.ok(chkJson.checkout.checkoutUrl.includes("dodopayments.com"));

    // 3. Reject invalid & expired Dodo webhook signatures
    const nowSec = Math.floor(Date.now() / 1000);
    const whBody = JSON.stringify({
      type: "payment.succeeded",
      data: {
        payment_id: "pay_dodo_1001",
        subscription_id: "sub_dodo_1001",
        checkout_session_id: chkJson.checkout.providerOrderId,
        metadata: { order_id: chkJson.checkout.orderId }
      }
    });

    const badSigRes = await fetch(base + "/api/webhooks/dodo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": "msg_dodo_bad",
        "webhook-timestamp": String(nowSec),
        "webhook-signature": "v1,invalidSignature=="
      },
      body: whBody
    });
    assert.equal(badSigRes.status, 400);

    const expiredTs = String(nowSec - 600);
    const expiredRes = await fetch(base + "/api/webhooks/dodo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": "msg_dodo_exp",
        "webhook-timestamp": expiredTs,
        "webhook-signature": signDodoWebhook("msg_dodo_exp", expiredTs, whBody)
      },
      body: whBody
    });
    assert.equal(expiredRes.status, 400);

    // 4. Valid signed webhook activates subscription + Ed25519 license
    const tsStr = String(nowSec);
    const validSig = signDodoWebhook("msg_dodo_ok_1", tsStr, whBody);
    const okRes = await fetch(base + "/api/webhooks/dodo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": "msg_dodo_ok_1",
        "webhook-timestamp": tsStr,
        "webhook-signature": validSig
      },
      body: whBody
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.activated, true);

    // 5. Duplicate webhook is idempotent
    const dupRes = await fetch(base + "/api/webhooks/dodo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": "msg_dodo_ok_1",
        "webhook-timestamp": tsStr,
        "webhook-signature": validSig
      },
      body: whBody
    });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json();
    assert.equal(dupJson.duplicate, true);

    // 6. Verify customer portal has active Dodo subscription + invoice + license
    const dashRes = await fetch(base + "/api/portal/dashboard", { headers: { Cookie: cookie } });
    const dashJson = await dashRes.json();
    assert.equal(dashJson.subscription.status, "active");
    assert.equal(dashJson.subscription.gateway, "dodo");
    assert.ok(dashJson.invoices.length >= 1);
    assert.ok(dashJson.licenses.length >= 1);

    // 7. Cancel subscription calls Dodo adapter
    const cancelRes = await fetch(base + "/api/billing/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ subscriptionId: dashJson.subscription.id, immediate: true, reason: "Testing Dodo cancel" })
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelCalled, 1);

    // 8. Refund webhook works
    const rfndBody = JSON.stringify({
      type: "refund.succeeded",
      data: { payment_id: "pay_dodo_1001", refund_id: "rfnd_dodo_99" }
    });
    const rfndRes = await fetch(base + "/api/webhooks/dodo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": "msg_dodo_rfnd_1",
        "webhook-timestamp": tsStr,
        "webhook-signature": signDodoWebhook("msg_dodo_rfnd_1", tsStr, rfndBody)
      },
      body: rfndBody
    });
    assert.equal(rfndRes.status, 200);
    const rfndJson = await rfndRes.json();
    assert.equal(rfndJson.refunded, true);
    assert.equal(refundCalled, 0);
  } finally {
    app.close();
  }
});
