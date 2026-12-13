"use strict";

const { cleanString, generateId, hmacSha256Hex, nowIso, safeEqualHex } = require("./security");
const { recordAudit } = require("./db");

function getPaymentConfig() {
  return {
    gateway: process.env.PAYMENT_GATEWAY === "stripe" ? "stripe" : "razorpay",
    mode: process.env.PAYMENT_MODE === "live" ? "live" : "test",
    razorpayKeyId: process.env.RAZORPAY_KEY_ID || "",
    razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET || "",
    razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || "dev-razorpay-webhook-secret-change-me",
    stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "dev-stripe-webhook-secret-change-me"
  };
}

async function createGatewayOrder({ amountInr, receiptId, gateway }) {
  const cfg = getPaymentConfig();
  const amountPaise = amountInr * 100;

  if (gateway === "razorpay" && cfg.razorpayKeyId && cfg.razorpayKeySecret) {
    const auth = Buffer.from(`${cfg.razorpayKeyId}:${cfg.razorpayKeySecret}`).toString("base64");
    const response = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: "INR",
        receipt: receiptId
      })
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Razorpay order creation failed: ${response.status} ${errText.slice(0, 200)}`);
    }
    const order = await response.json();
    return {
      orderId: order.id,
      keyId: cfg.razorpayKeyId,
      mode: cfg.mode,
      providerConfigured: true
    };
  }

  // Test sandbox mode (no live gateway keys configured)
  return {
    orderId: `order_sbx_${generateId("ord").slice(4)}`,
    keyId: cfg.razorpayKeyId || "rzp_test_sandbox",
    mode: "test",
    providerConfigured: false
  };
}

async function createCheckoutOrder(db, user, { planSlug, billingCycle = "monthly", gateway }, ipAddress = "") {
  const cycle = billingCycle === "annual" ? "annual" : "monthly";
  const cfg = getPaymentConfig();
  const selectedGateway = gateway === "stripe" || gateway === "razorpay" ? gateway : cfg.gateway;

  const plan = db.prepare("SELECT * FROM plans WHERE slug = ? AND is_active = 1").get(cleanString(planSlug, 64));
  if (!plan) {
    return { error: "Selected plan not found or inactive.", status: 404 };
  }
  if (plan.is_custom_pricing) {
    return { error: "Enterprise plans require custom annual pricing. Please submit an inquiry on /enterprise.", status: 400 };
  }

  const amountInr = cycle === "annual" ? plan.price_annual_inr : plan.price_monthly_inr;
  if (!amountInr || amountInr <= 0) {
    return { error: "Invalid plan pricing configuration.", status: 400 };
  }

  const ts = nowIso();
  const subId = generateId("sub");
  const payId = generateId("pay");

  let gatewayOrder;
  try {
    gatewayOrder = await createGatewayOrder({
      amountInr,
      receiptId: payId,
      gateway: selectedGateway
    });
  } catch (err) {
    return { error: err.message, status: 502 };
  }

  db.prepare(`
    INSERT INTO subscriptions (
      id, user_id, plan_id, billing_cycle, status, gateway, gateway_subscription_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'pending_payment', ?, ?, ?, ?)
  `).run(subId, user.id, plan.id, cycle, selectedGateway, gatewayOrder.orderId, ts, ts);

  db.prepare(`
    INSERT INTO payments (
      id, user_id, subscription_id, plan_id, gateway, gateway_order_id, amount_inr, currency, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'INR', 'created', ?, ?)
  `).run(payId, user.id, subId, plan.id, selectedGateway, gatewayOrder.orderId, amountInr, ts, ts);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "checkout.order_created",
    targetType: "payment",
    targetId: payId,
    metadata: { plan: plan.slug, billing_cycle: cycle, amount_inr: amountInr, gateway: selectedGateway },
    ipAddress
  });

  return {
    status: 201,
    checkout: {
      subscriptionId: subId,
      paymentId: payId,
      orderId: gatewayOrder.orderId,
      planSlug: plan.slug,
      planName: plan.name,
      billingCycle: cycle,
      amountInr,
      currency: "INR",
      gateway: selectedGateway,
      mode: gatewayOrder.mode,
      providerConfigured: gatewayOrder.providerConfigured,
      keyId: gatewayOrder.keyId
    }
  };
}

function verifyCheckoutSignature({ orderId, paymentId, signature }) {
  const cfg = getPaymentConfig();
  const secret = cfg.razorpayKeySecret || cfg.razorpayWebhookSecret;
  if (!orderId || !paymentId || !signature) return false;
  const expected = hmacSha256Hex(secret, `${orderId}|${paymentId}`);
  return safeEqualHex(expected, String(signature).trim());
}

function verifyWebhookSignature(gateway, rawBody, headers) {
  const cfg = getPaymentConfig();
  if (gateway === "razorpay") {
    const sig = headers["x-razorpay-signature"];
    if (!sig) return false;
    const expected = hmacSha256Hex(cfg.razorpayWebhookSecret, rawBody);
    return safeEqualHex(expected, String(sig).trim());
  }
  if (gateway === "stripe") {
    const sigHeader = headers["stripe-signature"];
    if (!sigHeader || typeof sigHeader !== "string") return false;
    const parts = Object.fromEntries(
      sigHeader.split(",").map((kv) => {
        const [k, v] = kv.split("=");
        return [k && k.trim(), v && v.trim()];
      })
    );
    if (!parts.t || !parts.v1) return false;
    const expected = hmacSha256Hex(cfg.stripeWebhookSecret, `${parts.t}.${rawBody}`);
    return safeEqualHex(expected, parts.v1);
  }
  return false;
}

function nextInvoiceNumber(db) {
  const year = new Date().getUTCFullYear();
  const count = db.prepare("SELECT COUNT(*) AS count FROM invoices").get().count + 1;
  return `DX-${year}-${String(count).padStart(4, "0")}`;
}

function activateSubscriptionFromVerifiedPayment(
  db,
  { orderId, paymentId, eventType = "payment.captured", verifiedViaWebhook = false },
  ipAddress = ""
) {
  const payment = db.prepare("SELECT * FROM payments WHERE gateway_order_id = ?").get(orderId);
  if (!payment) {
    return { error: "Payment order not found.", status: 404 };
  }

  const sub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(payment.subscription_id);
  if (!sub) {
    return { error: "Subscription not found.", status: 404 };
  }

  // Idempotent if already captured
  if (payment.status === "captured" && sub.status === "active") {
    if (verifiedViaWebhook && !payment.verified_via_webhook) {
      db.prepare("UPDATE payments SET verified_via_webhook = 1, raw_event_type = ?, updated_at = ? WHERE id = ?")
        .run(eventType, nowIso(), payment.id);
    }
    const existingInvoice = db.prepare("SELECT * FROM invoices WHERE payment_id = ?").get(payment.id);
    return { status: 200, activated: true, idempotent: true, subscription: sub, invoice: existingInvoice };
  }

  const ts = nowIso();
  const start = new Date();
  const days = sub.billing_cycle === "annual" ? 365 : 30;
  const end = new Date(start.getTime() + days * 86400_000);
  const periodStart = start.toISOString();
  const periodEnd = end.toISOString();

  db.prepare(`
    UPDATE payments
    SET status = 'captured',
        gateway_payment_id = ?,
        verified_via_webhook = CASE WHEN ? = 1 THEN 1 ELSE verified_via_webhook END,
        raw_event_type = ?,
        updated_at = ?
    WHERE id = ?
  `).run(paymentId, verifiedViaWebhook ? 1 : 0, eventType, ts, payment.id);

  // Expire any older active subscriptions for this user before activating the new one
  db.prepare(`
    UPDATE subscriptions SET status = 'expired', updated_at = ?
    WHERE user_id = ? AND id != ? AND status = 'active'
  `).run(ts, sub.user_id, sub.id);

  db.prepare(`
    UPDATE subscriptions
    SET status = 'active',
        current_period_start = ?,
        current_period_end = ?,
        cancel_at_period_end = 0,
        updated_at = ?
    WHERE id = ?
  `).run(periodStart, periodEnd, ts, sub.id);

  let invoice = db.prepare("SELECT * FROM invoices WHERE payment_id = ?").get(payment.id);
  if (!invoice) {
    const invId = generateId("inv");
    const invNum = nextInvoiceNumber(db);
    db.prepare(`
      INSERT INTO invoices (
        id, invoice_number, user_id, subscription_id, payment_id, amount_inr, currency, status,
        billing_period_start, billing_period_end, issued_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'INR', 'paid', ?, ?, ?)
    `).run(invId, invNum, sub.user_id, sub.id, payment.id, payment.amount_inr, periodStart, periodEnd, ts);
    invoice = db.prepare("SELECT * FROM invoices WHERE id = ?").get(invId);
  }

  recordAudit(db, {
    actorUserId: sub.user_id,
    action: "subscription.activated",
    targetType: "subscription",
    targetId: sub.id,
    metadata: { order_id: orderId, payment_id: paymentId, verified_via_webhook: verifiedViaWebhook },
    ipAddress
  });

  return {
    status: 200,
    activated: true,
    subscription: db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id),
    invoice
  };
}

function handleFailedPayment(db, { orderId, paymentId = "", reason = "Payment failed", eventType = "payment.failed" }) {
  const payment = db.prepare("SELECT * FROM payments WHERE gateway_order_id = ?").get(orderId);
  if (!payment) return { error: "Payment order not found.", status: 404 };

  const ts = nowIso();
  db.prepare(`
    UPDATE payments
    SET status = 'failed', gateway_payment_id = COALESCE(NULLIF(?, ''), gateway_payment_id),
        failure_reason = ?, raw_event_type = ?, updated_at = ?
    WHERE id = ?
  `).run(paymentId, cleanString(reason, 250), eventType, ts, payment.id);

  db.prepare(`
    UPDATE subscriptions SET status = 'past_due', updated_at = ? WHERE id = ? AND status != 'active'
  `).run(ts, payment.subscription_id);

  recordAudit(db, {
    actorUserId: payment.user_id,
    action: "payment.failed",
    targetType: "payment",
    targetId: payment.id,
    metadata: { order_id: orderId, reason }
  });

  return { status: 200, recorded: true };
}

function handleRefundEvent(db, { paymentId, refundStatus = "processed", eventType = "refund.processed" }) {
  const payment = db.prepare("SELECT * FROM payments WHERE gateway_payment_id = ? OR id = ?").get(paymentId, paymentId);
  if (!payment) return { error: "Payment not found.", status: 404 };

  const ts = nowIso();
  const nextPayStatus = refundStatus === "processed" ? "refunded" : payment.status;
  db.prepare(`
    UPDATE payments SET status = ?, refund_status = ?, raw_event_type = ?, updated_at = ? WHERE id = ?
  `).run(nextPayStatus, refundStatus, eventType, ts, payment.id);

  if (refundStatus === "processed") {
    db.prepare("UPDATE invoices SET status = 'refunded' WHERE payment_id = ?").run(payment.id);
    db.prepare("UPDATE subscriptions SET status = 'canceled', updated_at = ? WHERE id = ?").run(ts, payment.subscription_id);
  }

  recordAudit(db, {
    actorUserId: payment.user_id,
    action: "payment.refund_updated",
    targetType: "payment",
    targetId: payment.id,
    metadata: { refund_status: refundStatus }
  });

  return { status: 200, updated: true };
}

function cancelSubscription(db, user, subscriptionId, ipAddress = "") {
  const sub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(subscriptionId);
  if (!sub || (user.role !== "admin" && sub.user_id !== user.id)) {
    return { error: "Subscription not found.", status: 404 };
  }
  const ts = nowIso();
  db.prepare(`
    UPDATE subscriptions SET cancel_at_period_end = 1, status = 'canceled', updated_at = ? WHERE id = ?
  `).run(ts, sub.id);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "subscription.canceled",
    targetType: "subscription",
    targetId: sub.id,
    ipAddress
  });

  return { status: 200, canceled: true, subscription: db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id) };
}

module.exports = {
  getPaymentConfig,
  createCheckoutOrder,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  activateSubscriptionFromVerifiedPayment,
  handleFailedPayment,
  handleRefundEvent,
  cancelSubscription
};
