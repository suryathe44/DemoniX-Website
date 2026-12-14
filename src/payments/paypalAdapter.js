"use strict";

const { generateId } = require("../security");

function getConfig() {
  const rawMode = (process.env.PAYPAL_MODE || process.env.PAYPAL_ENVIRONMENT || "sandbox").toLowerCase();
  const env = rawMode === "live" ? "live" : "sandbox";
  return {
    clientId: process.env.PAYPAL_CLIENT_ID || "",
    clientSecret: process.env.PAYPAL_CLIENT_SECRET || "",
    webhookId: process.env.PAYPAL_WEBHOOK_ID || "",
    businessEmail: (process.env.PAYPAL_BUSINESS_EMAIL || "").trim(),
    environment: env,
    baseUrl: env === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com"
  };
}

class PayPalAdapter {
  constructor(sdkClient = null) {
    this.sdkClient = sdkClient;
  }

  async getAccessToken() {
    const cfg = getConfig();
    if (!cfg.clientId || !cfg.clientSecret) return null;
    const auth = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64");
    const res = await fetch(`${cfg.baseUrl}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: "grant_type=client_credentials"
    });
    if (!res.ok) {
      throw new Error(`PayPal OAuth failed: ${res.status}`);
    }
    const data = await res.json();
    return data.access_token;
  }

  async createOrder({ orderId, planName, billingCycle, amountMinor, currency = "USD", successUrl, cancelUrl }) {
    const cfg = getConfig();
    if (this.sdkClient && this.sdkClient.createOrder) {
      return this.sdkClient.createOrder({ orderId, planName, billingCycle, amountMinor, currency, successUrl, cancelUrl });
    }

    const token = await this.getAccessToken();
    if (!token) {
      return {
        provider: "paypal",
        providerOrderId: `pp_sbx_${generateId("ord").slice(4)}`,
        checkoutUrl: "",
        keyId: "",
        mode: cfg.environment === "live" ? "live" : "test",
        providerConfigured: false
      };
    }

    const baseAppUrl = process.env.APP_BASE_URL || "http://127.0.0.1:5175";
    const buildPayload = (includePayee) => {
      const unit = {
        reference_id: orderId,
        custom_id: orderId,
        description: `ArchonCoreX — ${planName} (${billingCycle})`,
        amount: {
          currency_code: currency.toUpperCase(),
          value: (Number(amountMinor) / 100).toFixed(2)
        }
      };
      if (includePayee && cfg.businessEmail) {
        unit.payee = { email_address: cfg.businessEmail };
      }
      return {
        intent: "CAPTURE",
        purchase_units: [unit],
        application_context: {
          brand_name: "DemoniX",
          return_url: successUrl || `${baseAppUrl}/portal?paypal_return=1&order_id=${encodeURIComponent(orderId)}`,
          cancel_url: cancelUrl || `${baseAppUrl}/pricing?checkout=cancelled`
        }
      };
    };

    const shouldIncludePayee = Boolean(
      cfg.businessEmail && (cfg.environment === "live" || cfg.businessEmail.endsWith("@business.example.com"))
    );
    const sendOrderRequest = (includePayee) =>
      fetch(`${cfg.baseUrl}/v2/checkout/orders`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(buildPayload(includePayee))
      });

    let res = await sendOrderRequest(shouldIncludePayee);
    if (!res.ok && res.status === 422 && shouldIncludePayee) {
      res = await sendOrderRequest(false);
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`PayPal order creation failed: ${res.status} ${errText.slice(0, 200)}`);
    }

    const order = await res.json();
    const approveLink = Array.isArray(order.links)
      ? order.links.find((l) => l.rel === "approve" || l.rel === "payer-action")
      : null;

    return {
      provider: "paypal",
      providerOrderId: order.id,
      checkoutUrl: approveLink ? approveLink.href : "",
      keyId: "",
      mode: cfg.environment === "live" ? "live" : "test",
      providerConfigured: true
    };
  }

  async captureOrder(providerOrderId) {
    if (this.sdkClient && this.sdkClient.captureOrder) {
      return this.sdkClient.captureOrder(providerOrderId);
    }
    const cfg = getConfig();
    const token = await this.getAccessToken();
    if (!token) {
      throw new Error("PayPal credentials are not configured.");
    }
    const res = await fetch(`${cfg.baseUrl}/v2/checkout/orders/${encodeURIComponent(providerOrderId)}/capture`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      }
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`PayPal capture failed: ${res.status} ${errText.slice(0, 200)}`);
    }
    const data = await res.json();
    const capture = data.purchase_units?.[0]?.payments?.captures?.[0];
    return {
      status: data.status,
      captureId: capture ? capture.id : data.id,
      captureStatus: capture ? capture.status : data.status
    };
  }

  async verifyWebhook(rawBody, headers) {
    const reqHeaders = {
      transmissionId: headers["paypal-transmission-id"],
      transmissionTime: headers["paypal-transmission-time"],
      certUrl: headers["paypal-cert-url"],
      authAlgo: headers["paypal-auth-algo"],
      transmissionSig: headers["paypal-transmission-sig"]
    };

    if (!reqHeaders.transmissionId || !reqHeaders.transmissionTime || !reqHeaders.certUrl || !reqHeaders.authAlgo || !reqHeaders.transmissionSig) {
      return false;
    }

    let webhookEvent;
    try {
      webhookEvent = JSON.parse(rawBody || "{}");
    } catch {
      return false;
    }

    if (this.sdkClient && this.sdkClient.verifyWebhookSignature) {
      return this.sdkClient.verifyWebhookSignature(rawBody, headers, webhookEvent);
    }

    const cfg = getConfig();
    const token = await this.getAccessToken();
    if (!token || !cfg.webhookId) {
      return false;
    }

    const res = await fetch(`${cfg.baseUrl}/v1/notifications/verify-webhook-signature`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        auth_algo: reqHeaders.authAlgo,
        cert_url: reqHeaders.certUrl,
        transmission_id: reqHeaders.transmissionId,
        transmission_sig: reqHeaders.transmissionSig,
        transmission_time: reqHeaders.transmissionTime,
        webhook_id: cfg.webhookId,
        webhook_event: webhookEvent
      })
    });

    if (!res.ok) return false;
    const verified = await res.json();
    return verified.verification_status === "SUCCESS";
  }

  async createRefund({ providerPaymentId, amountMinor, currency = "USD", reason }) {
    if (this.sdkClient && this.sdkClient.createRefund) {
      return this.sdkClient.createRefund({ providerPaymentId, amountMinor, currency, reason });
    }
    const cfg = getConfig();
    const token = await this.getAccessToken();
    if (!token) {
      return {
        providerRefundId: `pp_rfnd_sbx_${generateId("rf").slice(3)}`,
        status: "processing",
        providerConfigured: false
      };
    }

    const res = await fetch(`${cfg.baseUrl}/v2/payments/captures/${encodeURIComponent(providerPaymentId)}/refund`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        amount: {
          currency_code: currency.toUpperCase(),
          value: (Number(amountMinor) / 100).toFixed(2)
        },
        note_to_payer: String(reason || "Refund").slice(0, 200)
      })
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`PayPal refund failed: ${res.status} ${errText.slice(0, 200)}`);
    }
    const refund = await res.json();
    return {
      providerRefundId: refund.id,
      status: refund.status === "COMPLETED" ? "completed" : "processing",
      providerConfigured: true
    };
  }

  async cancelSubscription(providerSubscriptionId) {
    if (this.sdkClient && this.sdkClient.cancelSubscription) {
      return this.sdkClient.cancelSubscription(providerSubscriptionId);
    }
    const cfg = getConfig();
    const token = await this.getAccessToken();
    if (!token || !providerSubscriptionId || providerSubscriptionId.startsWith("pp_sbx_") || providerSubscriptionId.startsWith("PAYID-")) {
      return { cancelled: true, providerConfigured: false };
    }
    const res = await fetch(`${cfg.baseUrl}/v1/billing/subscriptions/${encodeURIComponent(providerSubscriptionId)}/cancel`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ reason: "Cancelled by customer" })
    });
    return { cancelled: res.ok, providerConfigured: true };
  }
}

module.exports = { PayPalAdapter };
