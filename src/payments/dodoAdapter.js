"use strict";

const crypto = require("crypto");
const { generateId } = require("../security");

function getConfig() {
  const rawEnv = (process.env.DODO_ENVIRONMENT || "test_mode").toLowerCase();
  const environment = rawEnv === "live_mode" || rawEnv === "live" ? "live_mode" : "test_mode";
  return {
    apiKey: (process.env.DODO_PAYMENTS_API_KEY || "").trim(),
    webhookSecret: (process.env.DODO_WEBHOOK_SECRET || "").trim(),
    environment,
    payWhatYouWant: process.env.DODO_PAY_WHAT_YOU_WANT === "true",
    baseUrl: environment === "live_mode" ? "https://live.dodopayments.com" : "https://test.dodopayments.com"
  };
}

function resolveDodoProductId(planSlug, billingCycle = "monthly") {
  const slug = String(planSlug || "").toLowerCase();
  const cycle = billingCycle === "annual" ? "annual" : "monthly";
  if (process.env.DODO_PRODUCT_MAP_JSON) {
    try {
      const map = JSON.parse(process.env.DODO_PRODUCT_MAP_JSON);
      if (map[`${slug}_${cycle}`]) return map[`${slug}_${cycle}`];
      if (map[slug]) return map[slug];
    } catch {
      // Ignore malformed JSON and fall back to individual env vars
    }
  }
  const normalized = slug.replace(/[^a-z0-9]+/g, "_").toUpperCase();
  const cycleKey = `DODO_PRODUCT_ID_${normalized}_${cycle.toUpperCase()}`;
  const baseKey = `DODO_PRODUCT_ID_${normalized}`;
  return (process.env[cycleKey] || process.env[baseKey] || "").trim();
}

function verifyStandardWebhookSignature(rawBody, headers, secret, toleranceSeconds = 300) {
  if (!secret || !headers) return false;
  const whId = headers["webhook-id"];
  const whTs = headers["webhook-timestamp"];
  const whSig = headers["webhook-signature"];
  if (!whId || !whTs || !whSig) return false;

  const tsNum = Number(whTs);
  if (!Number.isFinite(tsNum)) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > toleranceSeconds) return false;

  const secretBytes = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice(6), "base64")
    : Buffer.from(secret, "utf8");

  const signedContent = `${whId}.${whTs}.${rawBody || ""}`;
  const expectedSig = crypto.createHmac("sha256", secretBytes).update(signedContent).digest("base64");
  const expectedBuf = Buffer.from(expectedSig, "utf8");

  const signatures = String(whSig).split(" ").map((s) => s.trim()).filter(Boolean);
  for (const part of signatures) {
    const [version, sigVal] = part.split(",");
    if (version !== "v1" || !sigVal) continue;
    const sigBuf = Buffer.from(sigVal, "utf8");
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

class DodoAdapter {
  constructor(sdkClient = null) {
    this.sdkClient = sdkClient;
  }

  async createOrder({ orderId, planSlug, planName, billingCycle, amountMinor, currency = "USD", customerEmail, customerName, successUrl }) {
    const cfg = getConfig();
    if (this.sdkClient && this.sdkClient.createOrder) {
      return this.sdkClient.createOrder({ orderId, planSlug, planName, billingCycle, amountMinor, currency, customerEmail, customerName, successUrl });
    }

    if (!cfg.apiKey) {
      return {
        provider: "dodo",
        providerOrderId: `dodo_sbx_${generateId("cks").slice(4)}`,
        checkoutUrl: "",
        keyId: "",
        mode: cfg.environment === "live_mode" ? "live" : "test",
        providerConfigured: false
      };
    }

    const productId = resolveDodoProductId(planSlug, billingCycle);
    if (!productId) {
      const envKey = `DODO_PRODUCT_ID_${String(planSlug || "plan").replace(/[^a-z0-9]+/gi, "_").toUpperCase()}`;
      throw new Error(`Dodo product ID not configured for ${planName || planSlug}. Set ${envKey} in environment variables.`);
    }

    const baseAppUrl = process.env.APP_BASE_URL || "http://127.0.0.1:5175";
    const cartItem = { product_id: productId, quantity: 1 };
    if (cfg.payWhatYouWant && Number(amountMinor) > 0) {
      cartItem.amount = Number(amountMinor);
    }

    const payload = {
      product_cart: [cartItem],
      customer: {
        email: customerEmail,
        name: customerName || undefined
      },
      metadata: {
        order_id: orderId,
        plan_slug: String(planSlug || ""),
        billing_cycle: String(billingCycle || "monthly")
      },
      return_url: successUrl || `${baseAppUrl}/portal?dodo_return=1&order_id=${encodeURIComponent(orderId)}`
    };

    const res = await fetch(`${cfg.baseUrl}/checkouts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Dodo checkout creation failed: ${res.status} ${errText.slice(0, 200)}`);
    }

    const session = await res.json();
    return {
      provider: "dodo",
      providerOrderId: session.session_id || session.id,
      checkoutUrl: session.checkout_url || "",
      keyId: "",
      mode: cfg.environment === "live_mode" ? "live" : "test",
      providerConfigured: true
    };
  }

  async getCheckoutSession(sessionId) {
    if (this.sdkClient && this.sdkClient.getCheckoutSession) {
      return this.sdkClient.getCheckoutSession(sessionId);
    }
    const cfg = getConfig();
    if (!cfg.apiKey) {
      throw new Error("Dodo Payments API key is not configured.");
    }
    const res = await fetch(`${cfg.baseUrl}/checkouts/${encodeURIComponent(sessionId)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${cfg.apiKey}` }
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Dodo checkout lookup failed: ${res.status} ${errText.slice(0, 200)}`);
    }
    return res.json();
  }

  async getSubscription(subscriptionId) {
    if (this.sdkClient && this.sdkClient.getSubscription) {
      return this.sdkClient.getSubscription(subscriptionId);
    }
    const cfg = getConfig();
    if (!cfg.apiKey) {
      throw new Error("Dodo Payments API key is not configured.");
    }
    const res = await fetch(`${cfg.baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${cfg.apiKey}` }
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Dodo subscription lookup failed: ${res.status} ${errText.slice(0, 200)}`);
    }
    return res.json();
  }

  verifyWebhook(rawBody, headers) {
    if (this.sdkClient && this.sdkClient.verifyWebhook) {
      return this.sdkClient.verifyWebhook(rawBody, headers);
    }
    const cfg = getConfig();
    return verifyStandardWebhookSignature(rawBody, headers, cfg.webhookSecret);
  }

  async createRefund({ providerPaymentId, amountMinor, currency = "USD", reason }) {
    if (this.sdkClient && this.sdkClient.createRefund) {
      return this.sdkClient.createRefund({ providerPaymentId, amountMinor, currency, reason });
    }
    const cfg = getConfig();
    if (!cfg.apiKey) {
      return {
        providerRefundId: `dodo_rfnd_sbx_${generateId("rf").slice(3)}`,
        status: "processing",
        providerConfigured: false
      };
    }

    const res = await fetch(`${cfg.baseUrl}/refunds`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        payment_id: providerPaymentId,
        reason: String(reason || "Customer requested refund").slice(0, 200)
      })
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Dodo refund failed: ${res.status} ${errText.slice(0, 200)}`);
    }
    const refund = await res.json();
    return {
      providerRefundId: refund.refund_id || refund.id,
      status: refund.status === "succeeded" ? "completed" : "processing",
      providerConfigured: true
    };
  }

  async cancelSubscription(providerSubscriptionId) {
    if (this.sdkClient && this.sdkClient.cancelSubscription) {
      return this.sdkClient.cancelSubscription(providerSubscriptionId);
    }
    const cfg = getConfig();
    if (!cfg.apiKey || !providerSubscriptionId || String(providerSubscriptionId).startsWith("dodo_sbx_")) {
      return { cancelled: true, providerConfigured: false };
    }

    const res = await fetch(`${cfg.baseUrl}/subscriptions/${encodeURIComponent(providerSubscriptionId)}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ status: "cancelled" })
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Dodo subscription cancellation failed: ${res.status} ${errText.slice(0, 200)}`);
    }
    return { cancelled: true, providerConfigured: true };
  }
}

module.exports = { DodoAdapter, verifyStandardWebhookSignature, resolveDodoProductId };
