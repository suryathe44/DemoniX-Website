"use strict";

const Stripe = require("stripe");
const { generateId } = require("../security");

function getConfig() {
  return {
    secretKey: process.env.STRIPE_SECRET_KEY || "",
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "dev-stripe-webhook-secret-change-me",
    mode: process.env.PAYMENT_MODE === "live" ? "live" : "test"
  };
}

class StripeAdapter {
  constructor(sdkClient = null) {
    this.sdkClient = sdkClient;
  }

  getClient() {
    if (this.sdkClient) return this.sdkClient;
    const cfg = getConfig();
    if (!cfg.secretKey) return null;
    return new Stripe(cfg.secretKey);
  }

  async createOrder({ orderId, planName, billingCycle, amountMinor, currency = "USD", customerEmail, successUrl, cancelUrl }) {
    const cfg = getConfig();
    const client = this.getClient();
    if (!client) {
      return {
        provider: "stripe",
        providerOrderId: `cs_test_${generateId("st").slice(3)}`,
        checkoutUrl: "",
        keyId: "",
        mode: "test",
        providerConfigured: false
      };
    }

    const session = await client.checkout.sessions.create({
      mode: "payment",
      customer_email: customerEmail,
      line_items: [
        {
          price_data: {
            currency: currency.toLowerCase(),
            product_data: {
              name: `ArchonCoreX — ${planName} (${billingCycle})`
            },
            unit_amount: amountMinor
          },
          quantity: 1
        }
      ],
      metadata: {
        order_id: orderId,
        billing_cycle: billingCycle
      },
      success_url: successUrl || `${process.env.APP_BASE_URL || "http://127.0.0.1:5175"}/portal?checkout=success`,
      cancel_url: cancelUrl || `${process.env.APP_BASE_URL || "http://127.0.0.1:5175"}/pricing?checkout=cancelled`
    });

    return {
      provider: "stripe",
      providerOrderId: session.id,
      checkoutUrl: session.url || "",
      keyId: "",
      mode: cfg.mode,
      providerConfigured: true
    };
  }

  verifyWebhook(rawBody, headers) {
    const cfg = getConfig();
    const sig = headers["stripe-signature"];
    if (!sig || !rawBody) return null;

    const client = this.getClient() || new Stripe("sk_test_dummy_for_webhook_verification");
    try {
      return client.webhooks.constructEvent(rawBody, String(sig), cfg.webhookSecret);
    } catch {
      return null;
    }
  }

  async createRefund({ providerPaymentId, amountMinor, reason }) {
    const client = this.getClient();
    if (!client) {
      return {
        providerRefundId: `re_sbx_${generateId("sr").slice(3)}`,
        status: "processing",
        providerConfigured: false
      };
    }
    const refund = await client.refunds.create({
      payment_intent: providerPaymentId,
      amount: amountMinor,
      reason: "requested_by_customer",
      metadata: { internal_reason: String(reason || "").slice(0, 200) }
    });
    return {
      providerRefundId: refund.id,
      status: refund.status === "succeeded" ? "completed" : "processing",
      providerConfigured: true
    };
  }

  async cancelSubscription(providerSubscriptionId) {
    const client = this.getClient();
    if (!client || !providerSubscriptionId || !providerSubscriptionId.startsWith("sub_")) {
      return { cancelled: true, providerConfigured: false };
    }
    await client.subscriptions.cancel(providerSubscriptionId);
    return { cancelled: true, providerConfigured: true };
  }
}

module.exports = { StripeAdapter };
