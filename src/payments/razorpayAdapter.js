"use strict";

const Razorpay = require("razorpay");
const {
  validatePaymentVerification,
  validateWebhookSignature
} = require("razorpay/dist/utils/razorpay-utils");
const { generateId } = require("../security");

function getConfig() {
  return {
    keyId: process.env.RAZORPAY_KEY_ID || "",
    keySecret: process.env.RAZORPAY_KEY_SECRET || "",
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || "dev-razorpay-webhook-secret-change-me",
    mode: process.env.PAYMENT_MODE === "live" ? "live" : "test"
  };
}

class RazorpayAdapter {
  constructor(sdkClient = null) {
    this.sdkClient = sdkClient;
  }

  getClient() {
    if (this.sdkClient) return this.sdkClient;
    const cfg = getConfig();
    if (!cfg.keyId || !cfg.keySecret) return null;
    return new Razorpay({ key_id: cfg.keyId, key_secret: cfg.keySecret });
  }

  async createOrder({ orderId, amountMinor, currency = "INR", notes = {} }) {
    const cfg = getConfig();
    const client = this.getClient();
    if (!client) {
      return {
        provider: "razorpay",
        providerOrderId: `order_sbx_${generateId("rzp").slice(4)}`,
        checkoutUrl: "",
        keyId: cfg.keyId || "rzp_test_sandbox",
        mode: "test",
        providerConfigured: false
      };
    }

    const rzpOrder = await client.orders.create({
      amount: amountMinor,
      currency,
      receipt: orderId,
      notes
    });

    return {
      provider: "razorpay",
      providerOrderId: rzpOrder.id,
      checkoutUrl: "",
      keyId: cfg.keyId,
      mode: cfg.mode,
      providerConfigured: true
    };
  }

  verifyCheckoutPayment({ providerOrderId, providerPaymentId, signature }) {
    const cfg = getConfig();
    const secret = cfg.keySecret || cfg.webhookSecret;
    if (!providerOrderId || !providerPaymentId || !signature) return false;
    try {
      return validatePaymentVerification(
        { order_id: String(providerOrderId), payment_id: String(providerPaymentId) },
        String(signature),
        secret
      );
    } catch {
      return false;
    }
  }

  verifyWebhook(rawBody, headers) {
    const cfg = getConfig();
    const signature = headers["x-razorpay-signature"];
    if (!signature || !rawBody) return false;
    try {
      return validateWebhookSignature(rawBody, String(signature), cfg.webhookSecret);
    } catch {
      return false;
    }
  }

  async createRefund({ providerPaymentId, amountMinor, reason }) {
    const client = this.getClient();
    if (!client) {
      return {
        providerRefundId: `rfnd_sbx_${generateId("rf").slice(3)}`,
        status: "processing",
        providerConfigured: false
      };
    }
    const refund = await client.payments.refund(providerPaymentId, {
      amount: amountMinor,
      notes: { reason: String(reason || "").slice(0, 200) }
    });
    return {
      providerRefundId: refund.id,
      status: refund.status === "processed" ? "completed" : "processing",
      providerConfigured: true
    };
  }

  async cancelSubscription(providerSubscriptionId) {
    const client = this.getClient();
    if (!client || !providerSubscriptionId || providerSubscriptionId.startsWith("order_")) {
      return { cancelled: true, providerConfigured: false };
    }
    await client.subscriptions.cancel(providerSubscriptionId);
    return { cancelled: true, providerConfigured: true };
  }
}

module.exports = { RazorpayAdapter };
