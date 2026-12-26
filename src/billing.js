"use strict";

const { cleanString, generateId, nowIso, sha256 } = require("./security");
const { recordAudit } = require("./db");
const { RazorpayAdapter } = require("./payments/razorpayAdapter");
const { StripeAdapter } = require("./payments/stripeAdapter");
const { PayPalAdapter } = require("./payments/paypalAdapter");
const { DodoAdapter } = require("./payments/dodoAdapter");
const { DirectUpiAdapter } = require("./payments/directUpiAdapter");
const { selectPaymentProvider } = require("./payments/router");
const { getBusinessInfo } = require("./invoices");
const { sendAdminAlert, sendTransactionalEmail } = require("./notifications");
const { ensureUserOrganization } = require("./orgs");
const { issueSignedLicense } = require("./licensing");
const { runPurchaseToDeliveryProvisioning } = require("./provisioning");
const { syncToGoogleSheets } = require("./sheetsSync");

const defaultAdapters = {
  razorpay: new RazorpayAdapter(),
  stripe: new StripeAdapter(),
  paypal: new PayPalAdapter(),
  dodo: new DodoAdapter(),
  direct_upi: new DirectUpiAdapter()
};

function getGracePeriodDays() {
  return Math.max(0, Number(process.env.GRACE_PERIOD_DAYS || 7));
}

function getPlanAmountMinor(plan, billingCycle, currency) {
  const cycle = billingCycle === "annual" ? "annual" : "monthly";
  const cur = String(currency || "INR").toUpperCase();
  if (cur === "INR") {
    const major = cycle === "annual" ? plan.price_annual_inr : plan.price_monthly_inr;
    return Math.round(Number(major || 0) * 100);
  }
  const map = JSON.parse(plan.currency_prices_json || "{}");
  const entry = map[cur];
  if (!entry || !entry[cycle]) return 0;
  return Math.round(Number(entry[cycle]) * 100);
}

function getCouponStats(db, coupon) {
  if (!coupon) return { maxRedemptions: 0, usedCount: 0, remainingCount: null };
  const succeeded = db.prepare(`
    SELECT COUNT(*) AS count FROM coupon_redemptions WHERE coupon_id = ? AND status = 'succeeded'
  `).get(coupon.id).count;
  const max = Number(coupon.max_redemptions || 0);
  return {
    maxRedemptions: max,
    usedCount: succeeded,
    remainingCount: max > 0 ? Math.max(0, max - succeeded) : null
  };
}

function calculatePlanPrice(db, { plan, billingCycle = "monthly", currency = "INR", couponCode = "", user = null, enforceUserCheck = false }) {
  const cleanCode = cleanString(couponCode, 40).toUpperCase();

  if (plan.slug === "enterprise" || plan.is_custom_pricing) {
    if (cleanCode) {
      return {
        error: "Enterprise discounts require administrator approval. Please submit a request on /enterprise.",
        status: 403,
        requiresAdminApproval: true
      };
    }
    return { error: "Enterprise plans use custom pricing.", status: 400 };
  }

  const subtotalMinor = getPlanAmountMinor(plan, billingCycle, currency);
  if (subtotalMinor <= 0) {
    return { error: `No pricing configured for ${plan.name} in ${currency}.`, status: 400 };
  }

  let discountMinor = 0;
  let coupon = null;
  let couponStats = null;
  let autoApplied = false;
  let offerEnded = false;
  let offerMessage = "";

  if (!cleanCode) {
    // Check for active auto-apply founding campaign (e.g., DEMONIX75)
    const autoCpn = db.prepare("SELECT * FROM coupons WHERE auto_apply = 1 ORDER BY created_at DESC LIMIT 1").get();
    if (autoCpn) {
      const eligiblePlans = JSON.parse(autoCpn.eligible_plans_json || "[]");
      const planEligible = eligiblePlans.length === 0 || eligiblePlans.includes(plan.slug);
      couponStats = getCouponStats(db, autoCpn);

      if (autoCpn.campaign_status === "active" && autoCpn.is_active && planEligible) {
        if (couponStats.maxRedemptions > 0 && couponStats.remainingCount <= 0) {
          offerEnded = true;
          offerMessage = "This launch offer has ended.";
        } else {
          let userEligible = true;
          if (user) {
            if (autoCpn.requires_verified_user && !user.email_verified) userEligible = false;
            const prior = db.prepare(`
              SELECT status FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ? AND status = 'succeeded'
            `).get(autoCpn.id, user.id);
            if (prior) userEligible = false;
          }
          if (userEligible) {
            coupon = autoCpn;
            autoApplied = true;
          }
        }
      } else if (couponStats.maxRedemptions > 0 && couponStats.remainingCount <= 0) {
        offerEnded = true;
        offerMessage = "This launch offer has ended.";
      }
    }
  } else {
    coupon = db.prepare("SELECT * FROM coupons WHERE code = ?").get(cleanCode);
    if (!coupon) {
      return { error: "Invalid coupon code.", status: 400 };
    }
    if (coupon.campaign_status === "paused") {
      return { error: `Coupon campaign ${cleanCode} is currently paused.`, status: 400 };
    }
    if (coupon.campaign_status === "deactivated" || !coupon.is_active) {
      return { error: `Coupon campaign ${cleanCode} is no longer active.`, status: 400 };
    }
    if (coupon.valid_until && new Date(coupon.valid_until).getTime() <= Date.now()) {
      return { error: "Coupon has expired.", status: 400 };
    }

    const eligiblePlans = JSON.parse(coupon.eligible_plans_json || "[]");
    if (eligiblePlans.length > 0 && !eligiblePlans.includes(plan.slug)) {
      return { error: `Coupon ${cleanCode} is not eligible for the ${plan.name} plan.`, status: 400 };
    }

    couponStats = getCouponStats(db, coupon);
    if (couponStats.maxRedemptions > 0 && couponStats.remainingCount <= 0) {
      return { error: "This launch offer has ended.", status: 409, offerEnded: true };
    }

    if (enforceUserCheck && coupon.requires_verified_user) {
      if (!user || !user.email_verified) {
        return { error: `Email verification is required to redeem ${cleanCode}. Verify your email in the Customer Portal first.`, status: 403 };
      }
      const prior = db.prepare(`
        SELECT status FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ? AND status = 'succeeded'
      `).get(coupon.id, user.id);
      if (prior) {
        return { error: `You have already redeemed ${cleanCode}. Limit is 1 redemption per verified customer.`, status: 409 };
      }
    }
  }

  if (coupon) {
    if (coupon.discount_type === "percent") {
      discountMinor = Math.round((subtotalMinor * coupon.discount_value) / 100);
    } else if (coupon.discount_type === "fixed") {
      if (coupon.currency_code !== currency) {
        return { error: `Coupon ${coupon.code} is only valid for ${coupon.currency_code}.`, status: 400 };
      }
      discountMinor = Math.min(subtotalMinor, coupon.discount_value * 100);
    }
  }

  const taxableMinor = Math.max(0, subtotalMinor - discountMinor);
  const taxBps = Number(plan.tax_rate_bps !== undefined ? plan.tax_rate_bps : (process.env.DEFAULT_TAX_RATE_BPS || 0));
  const taxMinor = Math.round((taxableMinor * taxBps) / 10000);
  const totalMinor = taxableMinor + taxMinor;

  const renewalTaxMinor = Math.round((subtotalMinor * taxBps) / 10000);
  const renewalTotalMinor = subtotalMinor + renewalTaxMinor;

  return {
    subtotalMinor,
    discountMinor,
    discountPercent: coupon && coupon.discount_type === "percent" ? coupon.discount_value : 0,
    taxMinor,
    totalMinor,
    renewalSubtotalMinor: subtotalMinor,
    renewalTaxMinor,
    renewalTotalMinor,
    autoApplied,
    appliedCouponCode: coupon ? coupon.code : null,
    offerEnded,
    offerMessage,
    firstPeriodOnly: coupon ? Boolean(coupon.first_period_only) : false,
    remainingRedemptions: couponStats ? couponStats.remainingCount : null,
    maxRedemptions: couponStats ? couponStats.maxRedemptions : null,
    coupon
  };
}

function recordSubscriptionEvent(db, { subscriptionId, fromState, toState, reason = "", providerEventId = "" }) {
  db.prepare(`
    INSERT INTO subscription_events (id, subscription_id, from_state, to_state, reason, provider_event_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(generateId("sev"), subscriptionId, fromState || "none", toState, reason, providerEventId, nowIso());
}

function syncEntitlement(db, subscription, plan) {
  const ts = nowIso();
  let entStatus = "pending";
  if (subscription.status === "active") entStatus = "active";
  else if (subscription.status === "trialing") entStatus = "trialing";
  else if (subscription.status === "past_due") {
    entStatus = subscription.grace_until && new Date(subscription.grace_until).getTime() > Date.now()
      ? "grace_period"
      : "expired";
  } else if (subscription.status === "suspended" || subscription.status === "paused") entStatus = "suspended";
  else if (subscription.status === "cancelled" || subscription.status === "expired") entStatus = "expired";

  const productId = subscription.product_id || "prod_archoncorex";
  const existing = db.prepare("SELECT id FROM entitlements WHERE user_id = ? AND product_id = ?").get(subscription.user_id, productId);
  if (existing) {
    db.prepare(`
      UPDATE entitlements
      SET subscription_id = ?, plan_id = ?, status = ?, api_limit_monthly = ?, max_agents = ?,
          max_users = ?, audit_retention_days = ?, includes_standard_updates = ?,
          grace_until = ?, valid_until = ?, updated_at = ?
      WHERE id = ?
    `).run(
      subscription.id, plan.id, entStatus, plan.api_limit_monthly, plan.max_agents,
      plan.max_users, plan.audit_retention_days, plan.includes_standard_updates,
      subscription.grace_until || null, subscription.current_period_end || null, ts, existing.id
    );
  } else {
    db.prepare(`
      INSERT INTO entitlements (
        id, user_id, product_id, subscription_id, plan_id, status, api_limit_monthly,
        max_agents, max_users, audit_retention_days, includes_standard_updates, grace_until, valid_until, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      generateId("ent"), subscription.user_id, productId, subscription.id, plan.id, entStatus,
      plan.api_limit_monthly, plan.max_agents, plan.max_users, plan.audit_retention_days,
      plan.includes_standard_updates, subscription.grace_until || null, subscription.current_period_end || null, ts
    );
  }
}

async function createCheckoutOrder(
  db,
  user,
  { planSlug, billingCycle = "monthly", currency, provider: requestedProvider = null, deliveryModel = "hosted_saas", couponCode = "", idempotencyKey = "", baseUrl = "" },
  ipAddress = "",
  adapters = defaultAdapters
) {
  const cycle = billingCycle === "annual" ? "annual" : "monthly";
  const curCode = String(currency || user.preferred_currency || "INR").toUpperCase();
  const cleanIdem = cleanString(idempotencyKey, 100);

  if (cleanIdem) {
    const existingOrder = db.prepare("SELECT * FROM orders WHERE idempotency_key = ? AND user_id = ?").get(cleanIdem, user.id);
    if (existingOrder) {
      const existingPlan = db.prepare("SELECT * FROM plans WHERE id = ?").get(existingOrder.plan_id);
      return {
        status: 200,
        idempotent: true,
        checkout: {
          orderId: existingOrder.id,
          providerOrderId: existingOrder.provider_order_id,
          checkoutUrl: existingOrder.provider_checkout_url,
          planSlug: existingPlan ? existingPlan.slug : planSlug,
          planName: existingPlan ? existingPlan.name : "",
          billingCycle: existingOrder.billing_cycle,
          currency: existingOrder.currency,
          subtotalMinor: existingOrder.subtotal_minor,
          discountMinor: existingOrder.discount_minor,
          taxMinor: existingOrder.tax_minor,
          totalMinor: existingOrder.total_minor,
          amountInr: Math.round(existingOrder.total_minor / 100),
          provider: existingOrder.provider,
          gateway: existingOrder.provider,
          mode: process.env.PAYMENT_MODE === "live" ? "live" : "test"
        }
      };
    }
  }

  const plan = db.prepare("SELECT * FROM plans WHERE slug = ? AND is_active = 1").get(cleanString(planSlug, 64));
  if (!plan) return { error: "Selected plan not found or inactive.", status: 404 };

  const allowedModels = JSON.parse(plan.allowed_delivery_models_json || '["hosted_saas"]');
  const reqDelivery = ["hosted_saas", "self_hosted", "hybrid"].includes(deliveryModel) ? deliveryModel : "hosted_saas";
  if (!allowedModels.includes(reqDelivery)) {
    return { error: `The ${plan.name} plan does not support ${reqDelivery}. Allowed: ${allowedModels.join(", ")}.`, status: 403 };
  }

  const pricing = calculatePlanPrice(db, {
    plan,
    billingCycle: cycle,
    currency: curCode,
    couponCode,
    user,
    enforceUserCheck: true
  });
  if (pricing.error) return pricing;

  const route = selectPaymentProvider(db, {
    currency: curCode,
    country: user.country || "IN",
    requestedProvider
  });
  if (route.error) return route;

  const ts = nowIso();
  const orderId = generateId("ord");
  const subId = generateId("sub");
  const txId = generateId("txn");
  const adapter = adapters[route.provider];

  let gatewayOrder;
  try {
    const cleanBase = baseUrl ? String(baseUrl).replace(/\/+$/, "") : "";
    const returnFlag = route.provider === "dodo" ? "dodo_return=1" : "paypal_return=1";
    gatewayOrder = await adapter.createOrder({
      orderId,
      planSlug: plan.slug,
      planName: plan.name,
      billingCycle: cycle,
      amountMinor: pricing.totalMinor,
      currency: curCode,
      customerEmail: user.email,
      customerName: user.name || "",
      successUrl: cleanBase ? `${cleanBase}/portal?${returnFlag}&order_id=${encodeURIComponent(orderId)}` : undefined,
      cancelUrl: cleanBase ? `${cleanBase}/pricing?checkout=cancelled` : undefined,
      notes: { internal_order_id: orderId, user_id: user.id, plan: plan.slug }
    });
  } catch (err) {
    return { error: `Payment provider error: ${err.message}`, status: 502 };
  }

  db.exec("BEGIN IMMEDIATE;");
  try {
    db.prepare(`
      INSERT INTO orders (
        id, idempotency_key, user_id, product_id, plan_id, billing_cycle, currency,
        subtotal_minor, discount_minor, tax_minor, total_minor, coupon_id,
        provider, provider_order_id, provider_checkout_url, delivery_model, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(
      orderId, cleanIdem || null, user.id, plan.product_id || "prod_archoncorex", plan.id, cycle, curCode,
      pricing.subtotalMinor, pricing.discountMinor, pricing.taxMinor, pricing.totalMinor,
      pricing.coupon ? pricing.coupon.id : null,
      route.provider, gatewayOrder.providerOrderId, gatewayOrder.checkoutUrl || "", reqDelivery, ts, ts
    );

    db.prepare(`
      INSERT INTO subscriptions (
        id, user_id, product_id, plan_id, billing_cycle, currency, delivery_model, status, gateway, gateway_subscription_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `).run(subId, user.id, plan.product_id || "prod_archoncorex", plan.id, cycle, curCode, reqDelivery, route.provider, gatewayOrder.providerOrderId, ts, ts);

    recordSubscriptionEvent(db, { subscriptionId: subId, fromState: "none", toState: "pending", reason: "Checkout order created" });

    db.prepare(`
      INSERT INTO transactions (
        id, order_id, user_id, subscription_id, provider, amount_minor, currency, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'created', ?, ?)
    `).run(txId, orderId, user.id, subId, route.provider, pricing.totalMinor, curCode, ts, ts);

    // Keep legacy payments table synced for portal compatibility
    db.prepare(`
      INSERT INTO payments (
        id, user_id, subscription_id, plan_id, gateway, gateway_order_id, amount_inr, currency, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?)
    `).run(txId, user.id, subId, plan.id, route.provider, gatewayOrder.providerOrderId, Math.round(pricing.totalMinor / 100), curCode, ts, ts);

    if (pricing.coupon) {
      const stats = getCouponStats(db, pricing.coupon);
      if (stats.maxRedemptions > 0 && stats.remainingCount <= 0) {
        throw Object.assign(new Error("Coupon redemption limit reached."), { statusCode: 409 });
      }
      const existingRed = db.prepare("SELECT id, status FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ?")
        .get(pricing.coupon.id, user.id);
      if (existingRed) {
        if (existingRed.status === "succeeded") {
          throw Object.assign(new Error("Coupon already redeemed by this customer."), { statusCode: 409 });
        }
        db.prepare(`
          UPDATE coupon_redemptions SET order_id = ?, plan_slug = ?, provider = ?, status = 'reserved', updated_at = ?
          WHERE id = ?
        `).run(orderId, plan.slug, route.provider, ts, existingRed.id);
      } else {
        db.prepare(`
          INSERT INTO coupon_redemptions (id, coupon_id, user_id, order_id, plan_slug, provider, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
        `).run(generateId("crd"), pricing.coupon.id, user.id, orderId, plan.slug, route.provider, ts, ts);
      }
    }

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "checkout.order_created",
    targetType: "order",
    targetId: orderId,
    metadata: { plan: plan.slug, billing_cycle: cycle, currency: curCode, total_minor: pricing.totalMinor, provider: route.provider },
    ipAddress
  });

  return {
    status: 201,
    checkout: {
      orderId,
      subscriptionId: subId,
      transactionId: txId,
      providerOrderId: gatewayOrder.providerOrderId,
      checkoutUrl: gatewayOrder.checkoutUrl || "",
      planSlug: plan.slug,
      planName: plan.name,
      billingCycle: cycle,
      currency: curCode,
      subtotalMinor: pricing.subtotalMinor,
      discountMinor: pricing.discountMinor,
      taxMinor: pricing.taxMinor,
      totalMinor: pricing.totalMinor,
      renewalTotalMinor: pricing.renewalTotalMinor,
      autoApplied: pricing.autoApplied,
      appliedCouponCode: pricing.appliedCouponCode,
      discountPercent: pricing.discountPercent,
      firstPeriodOnly: pricing.firstPeriodOnly,
      remainingRedemptions: pricing.remainingRedemptions,
      amountInr: Math.round(pricing.totalMinor / 100),
      provider: route.provider,
      gateway: route.provider,
      mode: gatewayOrder.mode,
      providerConfigured: gatewayOrder.providerConfigured,
      keyId: gatewayOrder.keyId,
      upiUri: gatewayOrder.upiUri || "",
      upiId: gatewayOrder.upiId || "",
      payeeName: gatewayOrder.payeeName || "",
      qrDataUrl: gatewayOrder.qrDataUrl || ""
    }
  };
}

function nextInvoiceNumber(db) {
  const year = new Date().getUTCFullYear();
  const count = db.prepare("SELECT COUNT(*) AS count FROM invoices").get().count + 1;
  return `DX-${year}-${String(count).padStart(4, "0")}`;
}

function activateSubscriptionFromVerifiedPayment(
  db,
  { providerOrderId, internalOrderId = null, providerPaymentId, eventType = "payment.captured", providerEventId = "", verifiedViaWebhook = false },
  ipAddress = ""
) {
  const order = internalOrderId
    ? db.prepare("SELECT * FROM orders WHERE id = ?").get(internalOrderId)
    : db.prepare("SELECT * FROM orders WHERE provider_order_id = ?").get(providerOrderId);

  if (!order) return { error: "Order not found.", status: 404 };

  const tx = db.prepare("SELECT * FROM transactions WHERE order_id = ? ORDER BY created_at DESC LIMIT 1").get(order.id);
  const sub = tx ? db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(tx.subscription_id) : null;
  if (!tx || !sub) return { error: "Transaction or subscription not found.", status: 404 };

  // Idempotent if already captured and active
  if (tx.status === "captured" && sub.status === "active") {
    const existingInvoice = db.prepare("SELECT * FROM invoices WHERE order_id = ? OR payment_id = ?").get(order.id, tx.id);
    return { status: 200, activated: true, idempotent: true, subscription: sub, invoice: existingInvoice };
  }

  const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(order.plan_id);
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(order.user_id);
  const ts = nowIso();
  const start = new Date();
  const days = sub.billing_cycle === "annual" ? 365 : 30;
  const periodStart = start.toISOString();
  const periodEnd = new Date(start.getTime() + days * 86400_000).toISOString();

  db.exec("BEGIN IMMEDIATE;");
  let invoice;
  try {
    db.prepare("UPDATE orders SET status = 'paid', updated_at = ? WHERE id = ?").run(ts, order.id);

    if (order.coupon_id) {
      const coupon = db.prepare("SELECT * FROM coupons WHERE id = ?").get(order.coupon_id);
      if (coupon) {
        const stats = getCouponStats(db, coupon);
        if (stats.maxRedemptions > 0 && stats.usedCount >= stats.maxRedemptions) {
          throw Object.assign(new Error(`Coupon ${coupon.code} maximum redemptions (${stats.maxRedemptions}) reached.`), { statusCode: 409 });
        }
        const existingRed = db.prepare("SELECT id FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ?")
          .get(coupon.id, order.user_id);
        if (existingRed) {
          db.prepare("UPDATE coupon_redemptions SET status = 'succeeded', order_id = ?, updated_at = ? WHERE id = ?")
            .run(order.id, ts, existingRed.id);
        } else {
          db.prepare(`
            INSERT INTO coupon_redemptions (id, coupon_id, user_id, order_id, plan_slug, provider, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'succeeded', ?, ?)
          `).run(generateId("crd"), coupon.id, order.user_id, order.id, plan.slug, order.provider, ts, ts);
        }
        db.prepare("UPDATE coupons SET redemptions_count = ? WHERE id = ?").run(stats.usedCount + 1, coupon.id);
      }
    }

    db.prepare(`
      UPDATE transactions
      SET status = 'captured', provider_payment_id = ?, verified_via_webhook = CASE WHEN ? = 1 THEN 1 ELSE verified_via_webhook END, updated_at = ?
      WHERE id = ?
    `).run(providerPaymentId, verifiedViaWebhook ? 1 : 0, ts, tx.id);

    db.prepare(`
      UPDATE payments
      SET status = 'captured', gateway_payment_id = ?, verified_via_webhook = CASE WHEN ? = 1 THEN 1 ELSE verified_via_webhook END, raw_event_type = ?, updated_at = ?
      WHERE id = ?
    `).run(providerPaymentId, verifiedViaWebhook ? 1 : 0, eventType, ts, tx.id);

    // Expire older active subscriptions for this user
    const oldSubs = db.prepare("SELECT id, status FROM subscriptions WHERE user_id = ? AND id != ? AND status IN ('active', 'trialing', 'past_due')").all(sub.user_id, sub.id);
    for (const old of oldSubs) {
      db.prepare("UPDATE subscriptions SET status = 'expired', updated_at = ? WHERE id = ?").run(ts, old.id);
      recordSubscriptionEvent(db, { subscriptionId: old.id, fromState: old.status, toState: "expired", reason: "Replaced by new subscription" });
    }

    const prevState = sub.status;
    db.prepare(`
      UPDATE subscriptions
      SET status = 'active', current_period_start = ?, current_period_end = ?, grace_until = NULL, cancel_at_period_end = 0, updated_at = ?
      WHERE id = ?
    `).run(periodStart, periodEnd, ts, sub.id);

    recordSubscriptionEvent(db, {
      subscriptionId: sub.id,
      fromState: prevState,
      toState: "active",
      reason: eventType,
      providerEventId
    });

    const updatedSub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id);
    syncEntitlement(db, updatedSub, plan);

    invoice = db.prepare("SELECT * FROM invoices WHERE payment_id = ?").get(tx.id);
    if (!invoice) {
      const invId = generateId("inv");
      const invNum = nextInvoiceNumber(db);
      const bizInfo = JSON.stringify(getBusinessInfo());
      const custInfo = JSON.stringify({
        name: user.name,
        email: user.email,
        company: user.company,
        address: user.billing_address,
        tax_id: user.tax_id,
        country: user.country
      });
      db.prepare(`
        INSERT INTO invoices (
          id, invoice_number, user_id, subscription_id, payment_id, order_id, transaction_id, provider,
          amount_inr, currency, subtotal_minor, discount_minor, tax_minor, business_info_json, customer_billing_json,
          status, billing_period_start, billing_period_end, issued_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?)
      `).run(
        invId, invNum, sub.user_id, sub.id, tx.id, order.id, tx.id, order.provider,
        Math.round(order.total_minor / 100), order.currency,
        order.subtotal_minor, order.discount_minor, order.tax_minor, bizInfo, custInfo,
        periodStart, periodEnd, ts
      );
      invoice = db.prepare("SELECT * FROM invoices WHERE id = ?").get(invId);
    }

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const amountDisplay = `${order.currency} ${(order.total_minor / 100).toFixed(2)}`;
  sendTransactionalEmail(db, {
    userId: user.id,
    toEmail: user.email,
    templateKey: "payment_succeeded",
    context: { orderId: order.id, amountDisplay, provider: order.provider, paymentId: providerPaymentId }
  });
  sendTransactionalEmail(db, {
    userId: user.id,
    toEmail: user.email,
    templateKey: "subscription_activated",
    context: { planName: plan.name, billingCycle: sub.billing_cycle, periodEnd: periodEnd.slice(0, 10) }
  });
  sendTransactionalEmail(db, {
    userId: user.id,
    toEmail: user.email,
    templateKey: "invoice_generated",
    context: { invoiceNumber: invoice.invoice_number, amountDisplay }
  });

  syncToGoogleSheets("payment_receipt_invoice", {
    invoiceNumber: invoice.invoice_number,
    email: user.email,
    name: user.name,
    planName: plan.name,
    billingCycle: sub.billing_cycle,
    deliveryModel: order.delivery_model || "hosted_saas",
    currency: order.currency,
    amountDisplay,
    provider: order.provider,
    providerPaymentId,
    periodEnd: periodEnd.slice(0, 10)
  }).catch(() => {});

  sendAdminAlert(db, {
    eventKey: "payment_verified_and_activated",
    subject: `Payment verified & ${plan.name} activated (${user.email})`,
    summary: `Order ${order.id} | ${amountDisplay} via ${order.provider} (${providerPaymentId}) | Invoice ${invoice.invoice_number}.`
  });

  recordAudit(db, {
    actorUserId: sub.user_id,
    actorEmail: user.email,
    action: "subscription.activated",
    targetType: "subscription",
    targetId: sub.id,
    metadata: { order_id: order.id, provider: order.provider, provider_payment_id: providerPaymentId, verified_via_webhook: verifiedViaWebhook },
    ipAddress
  });

  const provisioning = runPurchaseToDeliveryProvisioning(db, order.id, ipAddress);

  return {
    status: 200,
    activated: true,
    subscription: db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id),
    invoice,
    provisioning
  };
}

function handleFailedPayment(db, { providerOrderId, internalOrderId = null, providerPaymentId = "", reason = "Payment failed", eventType = "payment.failed", providerEventId = "" }) {
  const order = internalOrderId
    ? db.prepare("SELECT * FROM orders WHERE id = ?").get(internalOrderId)
    : db.prepare("SELECT * FROM orders WHERE provider_order_id = ?").get(providerOrderId);
  if (!order) return { error: "Order not found.", status: 404 };

  const tx = db.prepare("SELECT * FROM transactions WHERE order_id = ? ORDER BY created_at DESC LIMIT 1").get(order.id);
  const sub = tx ? db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(tx.subscription_id) : null;
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(order.user_id);
  const ts = nowIso();
  const graceUntil = new Date(Date.now() + getGracePeriodDays() * 86400_000).toISOString();

  db.exec("BEGIN IMMEDIATE;");
  try {
    // Out-of-order guard: do not downgrade an already paid order
    if (order.status !== "paid") {
      db.prepare("UPDATE orders SET status = 'failed', updated_at = ? WHERE id = ?").run(ts, order.id);
      if (order.coupon_id) {
        db.prepare("UPDATE coupon_redemptions SET status = 'released', updated_at = ? WHERE order_id = ? AND status = 'reserved'")
          .run(ts, order.id);
      }
    }
    if (tx && tx.status !== "captured") {
      db.prepare(`
        UPDATE transactions
        SET status = 'failed', provider_payment_id = COALESCE(NULLIF(?, ''), provider_payment_id), failure_reason = ?, updated_at = ?
        WHERE id = ?
      `).run(providerPaymentId, cleanString(reason, 250), ts, tx.id);
      db.prepare(`
        UPDATE payments SET status = 'failed', failure_reason = ?, raw_event_type = ?, updated_at = ? WHERE id = ?
      `).run(cleanString(reason, 250), eventType, ts, tx.id);
    }
    if (sub && sub.status !== "active") {
      const prev = sub.status;
      db.prepare("UPDATE subscriptions SET status = 'past_due', grace_until = ?, updated_at = ? WHERE id = ?").run(graceUntil, ts, sub.id);
      recordSubscriptionEvent(db, { subscriptionId: sub.id, fromState: prev, toState: "past_due", reason, providerEventId });
      const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(sub.plan_id);
      syncEntitlement(db, db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id), plan);
    }
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  if (user) {
    sendTransactionalEmail(db, {
      userId: user.id,
      toEmail: user.email,
      templateKey: "payment_failed",
      context: { orderId: order.id, provider: order.provider, reason }
    });
    sendAdminAlert(db, {
      eventKey: "payment_failed",
      subject: `Payment failed (${order.provider}): ${user.email}`,
      summary: `Order ${order.id} failed via ${order.provider}: ${reason}`
    });
  }

  recordAudit(db, {
    actorUserId: order.user_id,
    action: "payment.failed",
    targetType: "order",
    targetId: order.id,
    metadata: { provider: order.provider, reason }
  });

  return { status: 200, recorded: true };
}

function handleRefundConfirmed(db, { providerPaymentId, providerRefundId = "", eventType = "refund.processed", providerEventId = "" }) {
  const tx = db.prepare("SELECT * FROM transactions WHERE provider_payment_id = ? OR id = ?").get(providerPaymentId, providerPaymentId);
  if (!tx) return { error: "Transaction not found.", status: 404 };

  const sub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(tx.subscription_id);
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(tx.user_id);
  const ts = nowIso();

  db.exec("BEGIN IMMEDIATE;");
  try {
    db.prepare("UPDATE transactions SET status = 'refunded', updated_at = ? WHERE id = ?").run(ts, tx.id);
    db.prepare("UPDATE payments SET status = 'refunded', refund_status = 'processed', raw_event_type = ?, updated_at = ? WHERE id = ?")
      .run(eventType, ts, tx.id);
    db.prepare("UPDATE invoices SET status = 'refunded' WHERE payment_id = ? OR transaction_id = ?").run(tx.id, tx.id);

    const existingRefund = db.prepare("SELECT * FROM refunds WHERE transaction_id = ?").get(tx.id);
    if (existingRefund) {
      db.prepare("UPDATE refunds SET status = 'completed', provider_refund_id = COALESCE(NULLIF(?, ''), provider_refund_id), updated_at = ? WHERE id = ?")
        .run(providerRefundId, ts, existingRefund.id);
    } else {
      db.prepare(`
        INSERT INTO refunds (id, transaction_id, order_id, user_id, provider, provider_refund_id, amount_minor, currency, reason, status, requested_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Provider refund webhook', 'completed', ?, ?, ?)
      `).run(generateId("rfd"), tx.id, tx.order_id, tx.user_id, tx.provider, providerRefundId, tx.amount_minor, tx.currency, tx.user_id, ts, ts);
    }

    if (sub) {
      const prev = sub.status;
      db.prepare("UPDATE subscriptions SET status = 'cancelled', updated_at = ? WHERE id = ?").run(ts, sub.id);
      recordSubscriptionEvent(db, { subscriptionId: sub.id, fromState: prev, toState: "cancelled", reason: "Refund completed", providerEventId });
      const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(sub.plan_id);
      syncEntitlement(db, db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id), plan);
    }
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  if (user) {
    sendTransactionalEmail(db, {
      userId: user.id,
      toEmail: user.email,
      templateKey: "refund_completed",
      context: { orderId: tx.order_id, amountDisplay: `${tx.currency} ${(tx.amount_minor / 100).toFixed(2)}`, provider: tx.provider }
    });
  }

  recordAudit(db, {
    actorUserId: tx.user_id,
    action: "refund.completed",
    targetType: "transaction",
    targetId: tx.id,
    metadata: { provider_refund_id: providerRefundId }
  });

  return { status: 200, refunded: true };
}

async function processWebhookEvent(db, provider, rawBody, headers, adapters = defaultAdapters) {
  const payloadHash = sha256(rawBody || "");
  let parsed = {};
  let providerEventId = "";
  let eventType = "";

  if (provider === "razorpay") {
    if (!adapters.razorpay.verifyWebhook(rawBody, headers)) {
      return { status: 400, error: "Invalid Razorpay webhook signature." };
    }
    try {
      parsed = JSON.parse(rawBody || "{}");
    } catch {
      return { status: 400, error: "Invalid JSON payload." };
    }
    eventType = parsed.event || "unknown";
    providerEventId = String(headers["x-razorpay-event-id"] || parsed.event_id || payloadHash);
  } else if (provider === "stripe") {
    const event = adapters.stripe.verifyWebhook(rawBody, headers);
    if (!event) {
      return { status: 400, error: "Invalid Stripe webhook signature." };
    }
    parsed = event;
    eventType = event.type || "unknown";
    providerEventId = String(event.id || payloadHash);
  } else if (provider === "paypal") {
    const valid = await adapters.paypal.verifyWebhook(rawBody, headers);
    if (!valid) {
      return { status: 400, error: "Invalid PayPal webhook signature." };
    }
    try {
      parsed = JSON.parse(rawBody || "{}");
    } catch {
      return { status: 400, error: "Invalid JSON payload." };
    }
    eventType = parsed.event_type || "unknown";
    providerEventId = String(parsed.id || headers["paypal-transmission-id"] || payloadHash);
  } else if (provider === "dodo") {
    const valid = await adapters.dodo.verifyWebhook(rawBody, headers);
    if (!valid) {
      return { status: 400, error: "Invalid Dodo Payments webhook signature." };
    }
    try {
      parsed = JSON.parse(rawBody || "{}");
    } catch {
      return { status: 400, error: "Invalid JSON payload." };
    }
    eventType = parsed.type || "unknown";
    providerEventId = String(headers["webhook-id"] || parsed.event_id || payloadHash);
  } else {
    return { status: 400, error: "Unknown payment provider." };
  }

  // Idempotent webhook event deduplication
  const existingEvent = db.prepare(`
    SELECT * FROM webhook_events WHERE provider = ? AND provider_event_id = ?
  `).get(provider, providerEventId);

  if (existingEvent && existingEvent.status === "processed") {
    return { status: 200, received: true, duplicate: true, eventId: providerEventId };
  }

  const ts = nowIso();
  const whId = existingEvent ? existingEvent.id : generateId("whk");
  if (!existingEvent) {
    db.prepare(`
      INSERT INTO webhook_events (id, provider, provider_event_id, event_type, payload_hash, status, received_at)
      VALUES (?, ?, ?, ?, ?, 'received', ?)
    `).run(whId, provider, providerEventId, eventType, payloadHash, ts);
  }

  try {
    let outcome = { status: 200, received: true, eventType };

    if (provider === "razorpay") {
      const entity = parsed.payload && parsed.payload.payment && parsed.payload.payment.entity;
      const refundEntity = parsed.payload && parsed.payload.refund && parsed.payload.refund.entity;

      if (eventType === "payment.captured" && entity) {
        outcome = activateSubscriptionFromVerifiedPayment(db, {
          providerOrderId: entity.order_id,
          providerPaymentId: entity.id,
          eventType,
          providerEventId,
          verifiedViaWebhook: true
        });
      } else if (eventType === "payment.failed" && entity) {
        outcome = handleFailedPayment(db, {
          providerOrderId: entity.order_id,
          providerPaymentId: entity.id,
          reason: entity.error_description || "Payment failed",
          eventType,
          providerEventId
        });
      } else if (eventType === "refund.processed" && refundEntity) {
        outcome = handleRefundConfirmed(db, {
          providerPaymentId: refundEntity.payment_id,
          providerRefundId: refundEntity.id,
          eventType,
          providerEventId
        });
      }
    } else if (provider === "stripe") {
      const obj = parsed.data && parsed.data.object ? parsed.data.object : {};
      const metaOrderId = obj.metadata && obj.metadata.order_id ? obj.metadata.order_id : null;

      if ((eventType === "checkout.session.completed" || eventType === "payment_intent.succeeded") && (metaOrderId || obj.id)) {
        outcome = activateSubscriptionFromVerifiedPayment(db, {
          internalOrderId: metaOrderId,
          providerOrderId: obj.id,
          providerPaymentId: obj.payment_intent || obj.id,
          eventType,
          providerEventId,
          verifiedViaWebhook: true
        });
      } else if (eventType === "payment_intent.payment_failed" && metaOrderId) {
        outcome = handleFailedPayment(db, {
          internalOrderId: metaOrderId,
          providerPaymentId: obj.id || "",
          reason: (obj.last_payment_error && obj.last_payment_error.message) || "Payment failed",
          eventType,
          providerEventId
        });
      } else if (eventType === "charge.refunded" && obj.payment_intent) {
        outcome = handleRefundConfirmed(db, {
          providerPaymentId: obj.payment_intent,
          providerRefundId: (obj.refunds && obj.refunds.data && obj.refunds.data[0] && obj.refunds.data[0].id) || "",
          eventType,
          providerEventId
        });
      }
    } else if (provider === "paypal") {
      const resource = parsed.resource || {};
      const ppOrderId = (resource.supplementary_data && resource.supplementary_data.related_ids && resource.supplementary_data.related_ids.order_id) || resource.custom_id || null;

      if (eventType === "PAYMENT.CAPTURE.COMPLETED") {
        outcome = activateSubscriptionFromVerifiedPayment(db, {
          internalOrderId: resource.custom_id || null,
          providerOrderId: ppOrderId,
          providerPaymentId: resource.id,
          eventType,
          providerEventId,
          verifiedViaWebhook: true
        });
      } else if (eventType === "PAYMENT.CAPTURE.DENIED" || eventType === "PAYMENT.CAPTURE.DECLINED") {
        outcome = handleFailedPayment(db, {
          internalOrderId: resource.custom_id || null,
          providerOrderId: ppOrderId,
          providerPaymentId: resource.id || "",
          reason: (resource.status_details && resource.status_details.reason) || "PayPal capture denied",
          eventType,
          providerEventId
        });
      } else if (eventType === "PAYMENT.CAPTURE.REFUNDED") {
        const links = Array.isArray(resource.links) ? resource.links : [];
        const upLink = links.find((l) => l.rel === "up");
        const captureIdFromLink = upLink && upLink.href ? upLink.href.split("/").pop() : "";
        outcome = handleRefundConfirmed(db, {
          providerPaymentId: resource.capture_id || captureIdFromLink || resource.id,
          providerRefundId: resource.id,
          eventType,
          providerEventId
        });
      } else if (eventType === "BILLING.SUBSCRIPTION.CANCELLED" && resource.id) {
        const sub = db.prepare("SELECT * FROM subscriptions WHERE gateway_subscription_id = ?").get(resource.id);
        if (sub) {
          const prev = sub.status;
          db.prepare("UPDATE subscriptions SET status = 'cancelled', auto_renew = 0, updated_at = ? WHERE id = ?").run(nowIso(), sub.id);
          recordSubscriptionEvent(db, { subscriptionId: sub.id, fromState: prev, toState: "cancelled", reason: eventType, providerEventId });
          const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(sub.plan_id);
          syncEntitlement(db, db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id), plan);
        }
      }
    } else if (provider === "dodo") {
      const data = parsed.data || {};
      const meta = data.metadata || {};
      const dodoOrderId = data.checkout_session_id || null;

      if (eventType === "payment.succeeded" || eventType === "subscription.active" || eventType === "subscription.renewed") {
        outcome = activateSubscriptionFromVerifiedPayment(db, {
          internalOrderId: meta.order_id || null,
          providerOrderId: dodoOrderId,
          providerPaymentId: data.payment_id || data.subscription_id || data.id || dodoOrderId,
          eventType,
          providerEventId,
          verifiedViaWebhook: true
        });
        if (outcome && outcome.subscription && data.subscription_id) {
          db.prepare("UPDATE subscriptions SET gateway_subscription_id = ?, updated_at = ? WHERE id = ?")
            .run(String(data.subscription_id), nowIso(), outcome.subscription.id);
        }
      } else if (eventType === "payment.failed") {
        outcome = handleFailedPayment(db, {
          internalOrderId: meta.order_id || null,
          providerOrderId: dodoOrderId,
          providerPaymentId: data.payment_id || data.id || "",
          reason: data.error_message || data.error_code || "Dodo payment failed",
          eventType,
          providerEventId
        });
      } else if (eventType === "refund.succeeded") {
        outcome = handleRefundConfirmed(db, {
          providerPaymentId: data.payment_id || "",
          providerRefundId: data.refund_id || data.id || "",
          eventType,
          providerEventId
        });
      } else if ((eventType === "subscription.cancelled" || eventType === "subscription.expired") && data.subscription_id) {
        const sub = db.prepare("SELECT * FROM subscriptions WHERE gateway_subscription_id = ?").get(data.subscription_id);
        if (sub) {
          const nextState = eventType === "subscription.expired" ? "expired" : "cancelled";
          const prev = sub.status;
          db.prepare("UPDATE subscriptions SET status = ?, auto_renew = 0, updated_at = ? WHERE id = ?").run(nextState, nowIso(), sub.id);
          recordSubscriptionEvent(db, { subscriptionId: sub.id, fromState: prev, toState: nextState, reason: eventType, providerEventId });
          const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(sub.plan_id);
          syncEntitlement(db, db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id), plan);
        }
      }
    }

    db.prepare("UPDATE webhook_events SET status = 'processed', processed_at = ? WHERE id = ?").run(nowIso(), whId);
    return { ...outcome, status: outcome.status || 200, eventId: providerEventId };
  } catch (err) {
    db.prepare("UPDATE webhook_events SET status = 'failed', error_message = ?, processed_at = ? WHERE id = ?")
      .run(String(err.message || "Error").slice(0, 300), nowIso(), whId);
    return { status: 500, error: "Webhook processing failed." };
  }
}

async function cancelSubscription(db, user, subscriptionId, ipAddress = "", adapters = defaultAdapters) {
  const sub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(subscriptionId);
  if (!sub || (user.role !== "admin" && sub.user_id !== user.id)) {
    return { error: "Subscription not found.", status: 404 };
  }
  const adapter = adapters[sub.gateway];
  if (adapter && sub.gateway_subscription_id) {
    try {
      await adapter.cancelSubscription(sub.gateway_subscription_id);
    } catch {
      // Log and proceed with internal cancellation
    }
  }
  const ts = nowIso();
  const prev = sub.status;
  db.prepare("UPDATE subscriptions SET cancel_at_period_end = 1, auto_renew = 0, status = 'cancelled', updated_at = ? WHERE id = ?")
    .run(ts, sub.id);
  recordSubscriptionEvent(db, { subscriptionId: sub.id, fromState: prev, toState: "cancelled", reason: "Cancelled by user" });

  const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(sub.plan_id);
  const updatedSub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id);
  syncEntitlement(db, updatedSub, plan);

  sendTransactionalEmail(db, {
    userId: user.id,
    toEmail: user.email,
    templateKey: "subscription_cancelled",
    context: { planName: plan.name }
  });
  sendAdminAlert(db, {
    eventKey: "subscription_cancelled",
    subject: `Subscription cancelled: ${user.email}`,
    summary: `Subscription ${sub.id} (${plan.name}) was cancelled.`
  });

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "subscription.cancelled",
    targetType: "subscription",
    targetId: sub.id,
    ipAddress
  });

  return { status: 200, canceled: true, cancelled: true, subscription: updatedSub };
}

function changeSubscriptionPlan(db, user, { subscriptionId, targetPlanSlug }, ipAddress = "") {
  const sub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(subscriptionId);
  if (!sub || (user.role !== "admin" && sub.user_id !== user.id)) {
    return { error: "Subscription not found.", status: 404 };
  }
  if (sub.status !== "active") {
    return { error: "Only active subscriptions can be upgraded or downgraded.", status: 400 };
  }
  const currentPlan = db.prepare("SELECT * FROM plans WHERE id = ?").get(sub.plan_id);
  const targetPlan = db.prepare("SELECT * FROM plans WHERE slug = ? AND is_active = 1").get(cleanString(targetPlanSlug, 64));
  if (!targetPlan || targetPlan.is_custom_pricing) {
    return { error: "Target plan not eligible for self-serve plan change.", status: 400 };
  }
  if (targetPlan.id === currentPlan.id) {
    return { error: "You are already on this plan.", status: 400 };
  }

  // Proration calculation based on remaining days in current period
  const curMinor = getPlanAmountMinor(currentPlan, sub.billing_cycle, sub.currency || "INR");
  const tgtMinor = getPlanAmountMinor(targetPlan, sub.billing_cycle, sub.currency || "INR");
  const nowMs = Date.now();
  const endMs = sub.current_period_end ? new Date(sub.current_period_end).getTime() : nowMs;
  const startMs = sub.current_period_start ? new Date(sub.current_period_start).getTime() : nowMs;
  const totalSpan = Math.max(endMs - startMs, 1);
  const remainingRatio = Math.max(0, Math.min(1, (endMs - nowMs) / totalSpan));
  const prorationDeltaMinor = Math.round((tgtMinor - curMinor) * remainingRatio);

  const ts = nowIso();
  db.prepare("UPDATE subscriptions SET plan_id = ?, updated_at = ? WHERE id = ?").run(targetPlan.id, ts, sub.id);
  recordSubscriptionEvent(db, {
    subscriptionId: sub.id,
    fromState: sub.status,
    toState: sub.status,
    reason: `Plan changed from ${currentPlan.slug} to ${targetPlan.slug}`
  });

  const updatedSub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id);
  syncEntitlement(db, updatedSub, targetPlan);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: tgtMinor > curMinor ? "subscription.upgraded" : "subscription.downgraded",
    targetType: "subscription",
    targetId: sub.id,
    metadata: { from: currentPlan.slug, to: targetPlan.slug, proration_delta_minor: prorationDeltaMinor },
    ipAddress
  });

  return {
    status: 200,
    changed: true,
    direction: tgtMinor > curMinor ? "upgrade" : "downgrade",
    prorationDeltaMinor,
    subscription: updatedSub
  };
}

function requestRefund(db, user, { transactionId, reason }, ipAddress = "") {
  const tx = db.prepare("SELECT * FROM transactions WHERE id = ?").get(transactionId);
  if (!tx || (user.role !== "admin" && tx.user_id !== user.id)) {
    return { error: "Transaction not found.", status: 404 };
  }
  if (tx.status !== "captured") {
    return { error: "Only captured transactions are eligible for refund requests.", status: 400 };
  }
  const existing = db.prepare("SELECT * FROM refunds WHERE transaction_id = ? AND status IN ('requested', 'approved', 'processing', 'completed')").get(tx.id);
  if (existing) {
    return { error: "A refund request already exists for this transaction.", status: 409 };
  }

  const cleanReason = cleanString(reason, 500);
  if (cleanReason.length < 5) return { error: "Please provide a refund reason (at least 5 characters).", status: 400 };

  const id = generateId("rfd");
  const ts = nowIso();
  db.prepare(`
    INSERT INTO refunds (id, transaction_id, order_id, user_id, provider, amount_minor, currency, reason, status, requested_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?)
  `).run(id, tx.id, tx.order_id, tx.user_id, tx.provider, tx.amount_minor, tx.currency, cleanReason, user.id, ts, ts);

  db.prepare("UPDATE payments SET refund_status = 'requested', updated_at = ? WHERE id = ?").run(ts, tx.id);

  sendTransactionalEmail(db, {
    userId: user.id,
    toEmail: user.email,
    templateKey: "refund_initiated",
    context: { orderId: tx.order_id, amountDisplay: `${tx.currency} ${(tx.amount_minor / 100).toFixed(2)}`, provider: tx.provider, status: "requested" }
  });

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "refund.requested",
    targetType: "refund",
    targetId: id,
    ipAddress
  });

  return { status: 201, refund: db.prepare("SELECT * FROM refunds WHERE id = ?").get(id) };
}

async function processAdminRefund(db, adminUser, refundId, { action = "approve" }, ipAddress = "", adapters = defaultAdapters) {
  const refund = db.prepare("SELECT * FROM refunds WHERE id = ?").get(refundId);
  if (!refund) return { error: "Refund request not found.", status: 404 };
  if (refund.status === "completed") return { error: "Refund is already completed.", status: 400 };

  const ts = nowIso();
  if (action === "reject") {
    db.prepare("UPDATE refunds SET status = 'rejected', reviewed_by = ?, updated_at = ? WHERE id = ?")
      .run(adminUser.id, ts, refund.id);
    recordAudit(db, { actorUserId: adminUser.id, actorEmail: adminUser.email, action: "refund.rejected", targetType: "refund", targetId: refund.id, ipAddress });
    return { status: 200, refund: db.prepare("SELECT * FROM refunds WHERE id = ?").get(refund.id) };
  }

  const tx = db.prepare("SELECT * FROM transactions WHERE id = ?").get(refund.transaction_id);
  const adapter = adapters[refund.provider];
  if (!adapter || !tx) return { error: "Provider adapter or transaction missing.", status: 500 };

  let providerRes;
  try {
    providerRes = await adapter.createRefund({
      providerPaymentId: tx.provider_payment_id || tx.id,
      amountMinor: refund.amount_minor,
      reason: refund.reason
    });
  } catch (err) {
    db.prepare("UPDATE refunds SET status = 'failed', reviewed_by = ?, updated_at = ? WHERE id = ?")
      .run(adminUser.id, ts, refund.id);
    return { error: `Provider refund failed: ${err.message}`, status: 502 };
  }

  db.prepare(`
    UPDATE refunds SET status = ?, provider_refund_id = ?, reviewed_by = ?, updated_at = ? WHERE id = ?
  `).run(providerRes.status, providerRes.providerRefundId, adminUser.id, ts, refund.id);

  if (providerRes.status === "completed") {
    handleRefundConfirmed(db, {
      providerPaymentId: tx.provider_payment_id || tx.id,
      providerRefundId: providerRes.providerRefundId,
      eventType: "admin.refund_confirmed"
    });
  }

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "refund.approved",
    targetType: "refund",
    targetId: refund.id,
    metadata: { provider_refund_id: providerRes.providerRefundId, status: providerRes.status },
    ipAddress
  });

  return { status: 200, refund: db.prepare("SELECT * FROM refunds WHERE id = ?").get(refund.id) };
}

async function capturePayPalOrder(db, user, { orderId, providerOrderId }, ipAddress = "", adapters = defaultAdapters) {
  const order = orderId
    ? db.prepare("SELECT * FROM orders WHERE id = ? AND provider = 'paypal'").get(cleanString(orderId, 80))
    : db.prepare("SELECT * FROM orders WHERE provider_order_id = ? AND provider = 'paypal'").get(cleanString(providerOrderId, 80));

  if (!order || (user.role !== "admin" && order.user_id !== user.id)) {
    return { error: "PayPal order not found.", status: 404 };
  }

  let cap;
  try {
    cap = await adapters.paypal.captureOrder(order.provider_order_id);
  } catch (err) {
    return { error: err.message, status: 502 };
  }

  if (cap.captureStatus !== "COMPLETED" && cap.status !== "COMPLETED") {
    return { error: `PayPal capture status is ${cap.captureStatus || cap.status}. Subscription not activated.`, status: 400 };
  }

  return activateSubscriptionFromVerifiedPayment(
    db,
    {
      internalOrderId: order.id,
      providerOrderId: order.provider_order_id,
      providerPaymentId: cap.captureId,
      eventType: "paypal.capture_verified",
      verifiedViaWebhook: false
    },
    ipAddress
  );
}

function submitDirectUpiUtr(db, user, { orderId, utrNumber }, ipAddress = "") {
  const cleanOrderId = cleanString(orderId, 80);
  const cleanUtr = cleanString(utrNumber, 32).toUpperCase();
  if (!/^[A-Z0-9]{10,24}$/.test(cleanUtr)) {
    return { error: "Please enter a valid 10-24 character UPI UTR / Reference Number.", status: 400 };
  }

  const order = db.prepare("SELECT * FROM orders WHERE id = ? AND provider = 'direct_upi'").get(cleanOrderId);
  if (!order || (user.role !== "admin" && order.user_id !== user.id)) {
    return { error: "Direct UPI order not found.", status: 404 };
  }
  if (order.status === "paid") {
    return { error: "Order is already paid.", status: 400 };
  }

  const dupUtr = db.prepare("SELECT id FROM orders WHERE utr_number = ? AND id != ?").get(cleanUtr, order.id);
  if (dupUtr) {
    return { error: "This UTR number has already been submitted for another order.", status: 409 };
  }

  db.prepare("UPDATE orders SET utr_number = ?, status = 'pending_verification', updated_at = ? WHERE id = ?")
    .run(cleanUtr, nowIso(), order.id);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "upi.utr_submitted",
    targetType: "order",
    targetId: order.id,
    metadata: { utr_number: cleanUtr },
    ipAddress
  });

  return { status: 200, submitted: true, orderId: order.id, utrNumber: cleanUtr, orderStatus: "pending_verification" };
}

function adminVerifyDirectUpi(db, adminUser, orderId, { action = "approve" }, ipAddress = "") {
  const order = db.prepare("SELECT * FROM orders WHERE id = ? AND provider = 'direct_upi'").get(cleanString(orderId, 80));
  if (!order) return { error: "Direct UPI order not found.", status: 404 };

  if (action === "reject") {
    const res = handleFailedPayment(db, {
      internalOrderId: order.id,
      providerOrderId: order.provider_order_id,
      reason: "UPI UTR rejected by admin",
      eventType: "admin.upi_rejected"
    });
    recordAudit(db, {
      actorUserId: adminUser.id,
      actorEmail: adminUser.email,
      action: "admin.upi_rejected",
      targetType: "order",
      targetId: order.id,
      metadata: { utr_number: order.utr_number },
      ipAddress
    });
    return res;
  }

  const res = activateSubscriptionFromVerifiedPayment(
    db,
    {
      internalOrderId: order.id,
      providerOrderId: order.provider_order_id,
      providerPaymentId: order.utr_number || `utr_${order.id}`,
      eventType: "admin.upi_approved",
      verifiedViaWebhook: false
    },
    ipAddress
  );

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.upi_approved",
    targetType: "order",
    targetId: order.id,
    metadata: { utr_number: order.utr_number },
    ipAddress
  });

  return res;
}

async function verifyDodoCheckout(db, user, { orderId = "" } = {}, ipAddress = "", adapters = defaultAdapters) {
  const cleanOrderId = cleanString(orderId, 80);
  const order = cleanOrderId
    ? db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ? AND provider = 'dodo'").get(cleanOrderId, user.id)
    : db.prepare("SELECT * FROM orders WHERE user_id = ? AND provider = 'dodo' AND status = 'pending' ORDER BY created_at DESC LIMIT 1").get(user.id);
  if (!order) {
    return { error: "Dodo order not found.", status: 404 };
  }
  if (order.status === "paid") {
    return { status: 200, activated: true, alreadyActive: true };
  }

  let session;
  try {
    session = await adapters.dodo.getCheckoutSession(order.provider_order_id);
  } catch (err) {
    return { error: `Dodo verification failed: ${err.message}`, status: 502 };
  }

  let isVerifiedPaid = session && session.payment_status === "succeeded";
  const dodoSubId = session && session.subscription_id ? String(session.subscription_id) : "";
  if (!isVerifiedPaid && dodoSubId) {
    try {
      const subDetails = await adapters.dodo.getSubscription(dodoSubId);
      if (subDetails && (subDetails.status === "active" || subDetails.status === "trialing")) {
        isVerifiedPaid = true;
      }
    } catch {
      // Fall through if subscription lookup fails
    }
  }

  if (!isVerifiedPaid) {
    return {
      status: 202,
      activated: false,
      paymentStatus: (session && session.payment_status) || "pending"
    };
  }

  const res = activateSubscriptionFromVerifiedPayment(
    db,
    {
      internalOrderId: order.id,
      providerOrderId: order.provider_order_id,
      providerPaymentId: (session && (session.payment_id || session.subscription_id)) || order.provider_order_id,
      eventType: "dodo.checkout_verified",
      verifiedViaWebhook: false
    },
    ipAddress
  );
  if (res && res.subscription && dodoSubId) {
    db.prepare("UPDATE subscriptions SET gateway_subscription_id = ?, updated_at = ? WHERE id = ?")
      .run(dodoSubId, nowIso(), res.subscription.id);
  }
  return res;
}

/**
 * Activate a single-use 7-day no-card Developer trial for an authenticated user.
 */
function startDeveloperTrial(db, user, ipAddress = "") {
  const existingActive = db.prepare(`
    SELECT id, status FROM subscriptions
    WHERE user_id = ? AND status IN ('active', 'trialing', 'grace_period')
    LIMIT 1
  `).get(user.id);
  if (existingActive) {
    return { error: "You already have an active or trialing subscription.", status: 409, code: "ALREADY_ACTIVE" };
  }

  const priorTrial = db.prepare(`
    SELECT id FROM subscriptions
    WHERE user_id = ? AND gateway_subscription_id LIKE 'trial_%'
    LIMIT 1
  `).get(user.id);
  if (priorTrial) {
    return { error: "Your 7-day free trial has already been used on this account.", status: 409, code: "TRIAL_USED" };
  }

  const plan = db.prepare("SELECT * FROM plans WHERE slug = 'developer'").get();
  if (!plan) {
    return { error: "Developer plan is currently unavailable.", status: 404 };
  }

  const subId = generateId("sub");
  const trialGatewaySubId = `trial_${subId}`;
  const ts = nowIso();
  const periodEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const org = ensureUserOrganization(db, user);

  db.exec("BEGIN IMMEDIATE;");
  try {
    db.prepare(`
      INSERT INTO subscriptions (
        id, user_id, organization_id, product_id, plan_id, billing_cycle, currency, delivery_model,
        status, gateway, gateway_subscription_id, current_period_start, current_period_end,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'monthly', 'USD', 'hybrid', 'trialing', 'dodo', ?, ?, ?, ?, ?)
    `).run(
      subId,
      user.id,
      org.id,
      plan.product_id || "prod_archoncorex",
      plan.id,
      trialGatewaySubId,
      ts,
      periodEnd,
      ts,
      ts
    );

    recordSubscriptionEvent(db, {
      subscriptionId: subId,
      fromState: "none",
      toState: "trialing",
      reason: "7-day no-card Developer trial started"
    });

    const subscription = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(subId);
    syncEntitlement(db, subscription, plan);
    const trialLicense = issueSignedLicense(db, {
      userId: user.id,
      organizationId: org.id,
      subscription,
      plan,
      deliveryModel: "self_hosted",
      actorUserId: user.id
    });

    db.exec("COMMIT;");
    recordAudit(db, {
      actorUserId: user.id,
      actorEmail: user.email,
      action: "subscription.trial_started",
      targetType: "subscription",
      targetId: subId,
      metadata: { plan: plan.slug, trial_ends_at: periodEnd, license_id: trialLicense.license_key_id },
      ipAddress
    });
    return { status: 201, subscription, trialEndsAt: periodEnd, license: trialLicense };
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
}

module.exports = {
  calculatePlanPrice,
  createCheckoutOrder,
  capturePayPalOrder,
  verifyDodoCheckout,
  submitDirectUpiUtr,
  adminVerifyDirectUpi,
  activateSubscriptionFromVerifiedPayment,
  handleFailedPayment,
  handleRefundConfirmed,
  processWebhookEvent,
  cancelSubscription,
  changeSubscriptionPlan,
  requestRefund,
  processAdminRefund,
  startDeveloperTrial,
  syncEntitlement,
  defaultAdapters
};
