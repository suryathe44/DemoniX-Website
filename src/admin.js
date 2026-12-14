"use strict";

const { cleanString, generateId, isValidEmail, nowIso } = require("./security");
const { recordAudit } = require("./db");

function getAdminOverview(db) {
  const customers = db.prepare(`
    SELECT id, email, name, company, role, status, email_verified, created_at
    FROM users
    ORDER BY created_at DESC
    LIMIT 100
  `).all();

  const subscriptions = db.prepare(`
    SELECT s.*, u.email AS user_email, u.name AS user_name, p.name AS plan_name, p.slug AS plan_slug
    FROM subscriptions s
    JOIN users u ON u.id = s.user_id
    JOIN plans p ON p.id = s.plan_id
    ORDER BY s.created_at DESC
    LIMIT 100
  `).all();

  const plans = db.prepare("SELECT * FROM plans ORDER BY sort_order ASC").all();

  const payments = db.prepare(`
    SELECT py.*, u.email AS user_email, pl.name AS plan_name
    FROM payments py
    JOIN users u ON u.id = py.user_id
    JOIN plans pl ON pl.id = py.plan_id
    ORDER BY py.created_at DESC
    LIMIT 100
  `).all();

  const invoices = db.prepare(`
    SELECT i.*, u.email AS user_email
    FROM invoices i
    JOIN users u ON u.id = i.user_id
    ORDER BY i.issued_at DESC
    LIMIT 100
  `).all();

  const apiUsage = db.prepare(`
    SELECT k.id, k.name, k.role, k.key_prefix, k.status, k.usage_count, k.last_used_at, u.email AS user_email
    FROM api_keys k
    JOIN users u ON u.id = k.user_id
    ORDER BY k.usage_count DESC, k.created_at DESC
    LIMIT 100
  `).all();

  const supportRequests = db.prepare(`
    SELECT sr.*, u.email AS user_email, u.name AS user_name
    FROM support_requests sr
    JOIN users u ON u.id = sr.user_id
    ORDER BY sr.created_at DESC
    LIMIT 100
  `).all();

  const enterpriseLeads = db.prepare(`
    SELECT * FROM enterprise_leads ORDER BY created_at DESC LIMIT 100
  `).all();

  const changelog = db.prepare(`
    SELECT * FROM changelog_entries ORDER BY published_at DESC LIMIT 50
  `).all();

  const auditEvents = db.prepare(`
    SELECT * FROM audit_events ORDER BY created_at DESC LIMIT 100
  `).all();

  const products = db.prepare("SELECT * FROM products ORDER BY created_at ASC").all();
  const currencies = db.prepare("SELECT * FROM currencies ORDER BY code ASC").all();
  const paymentProviders = db.prepare("SELECT * FROM payment_providers ORDER BY id ASC").all();
  const coupons = db.prepare("SELECT * FROM coupons ORDER BY created_at DESC").all();
  const transactions = db.prepare(`
    SELECT t.*, u.email AS user_email, o.billing_cycle
    FROM transactions t
    JOIN users u ON u.id = t.user_id
    JOIN orders o ON o.id = t.order_id
    ORDER BY t.created_at DESC
    LIMIT 100
  `).all();
  const refunds = db.prepare(`
    SELECT r.*, u.email AS user_email
    FROM refunds r
    JOIN users u ON u.id = r.user_id
    ORDER BY r.created_at DESC
    LIMIT 100
  `).all();
  const webhookEvents = db.prepare(`
    SELECT * FROM webhook_events ORDER BY received_at DESC LIMIT 100
  `).all();
  const pendingUpiOrders = db.prepare(`
    SELECT o.*, u.email AS user_email, p.name AS plan_name
    FROM orders o
    JOIN users u ON u.id = o.user_id
    JOIN plans p ON p.id = o.plan_id
    WHERE o.provider = 'direct_upi' AND o.status IN ('pending', 'pending_verification')
    ORDER BY o.created_at DESC
    LIMIT 100
  `).all();
  const organizations = db.prepare("SELECT * FROM organizations ORDER BY created_at DESC LIMIT 100").all();
  const deployments = db.prepare("SELECT * FROM deployments ORDER BY created_at DESC LIMIT 100").all();
  const licenses = db.prepare("SELECT id, license_key_id, user_id, organization_id, delivery_model, product_edition, status, issued_at, expires_at, revocation_reason FROM licenses ORDER BY created_at DESC LIMIT 100").all();
  const releases = db.prepare("SELECT * FROM releases ORDER BY published_at DESC LIMIT 50").all();
  const provisioningJobs = db.prepare("SELECT * FROM provisioning_jobs ORDER BY created_at DESC LIMIT 100").all();
  const emailDeliveries = db.prepare("SELECT * FROM email_notifications ORDER BY created_at DESC LIMIT 100").all();
  const couponRedemptions = db.prepare(`
    SELECT cr.*, c.code AS coupon_code, u.email AS user_email, o.provider_order_id, t.provider_payment_id, o.total_minor, o.currency
    FROM coupon_redemptions cr
    JOIN coupons c ON c.id = cr.coupon_id
    JOIN users u ON u.id = cr.user_id
    LEFT JOIN orders o ON o.id = cr.order_id
    LEFT JOIN transactions t ON t.order_id = cr.order_id
    ORDER BY cr.updated_at DESC
    LIMIT 100
  `).all();

  const activeSubs = subscriptions.filter((s) => s.status === "active");
  const cancelledSubs = subscriptions.filter((s) => s.status === "cancelled" || s.status === "expired");
  let mrrInr = 0;
  for (const s of activeSubs) {
    const plan = plans.find((p) => p.id === s.plan_id);
    if (!plan) continue;
    mrrInr += s.billing_cycle === "annual" ? Math.round((plan.price_annual_inr || 0) / 12) : (plan.price_monthly_inr || 0);
  }
  const metrics = {
    totalCustomers: customers.filter((c) => c.role === "customer").length,
    activeSubscriptions: activeSubs.length,
    mrrInr,
    arrInr: mrrInr * 12,
    successfulTransactions: transactions.filter((t) => t.status === "captured").length,
    failedTransactions: transactions.filter((t) => t.status === "failed").length,
    refundTotals: refunds.filter((r) => r.status === "completed").length,
    razorpayTransactions: transactions.filter((t) => t.provider === "razorpay").length,
    stripeTransactions: transactions.filter((t) => t.provider === "stripe").length,
    subscriptionChurn: cancelledSubs.length,
    providerRevenue: {
      razorpayMinor: transactions.filter((t) => t.provider === "razorpay" && t.status === "captured").reduce((a, b) => a + b.amount_minor, 0),
      stripeMinor: transactions.filter((t) => t.provider === "stripe" && t.status === "captured").reduce((a, b) => a + b.amount_minor, 0)
    }
  };

  return {
    metrics,
    customers,
    subscriptions,
    plans,
    products,
    currencies,
    paymentProviders,
    coupons,
    payments,
    transactions,
    refunds,
    webhookEvents,
    pendingUpiOrders,
    organizations,
    deployments,
    licenses,
    releases,
    provisioningJobs,
    emailDeliveries,
    couponRedemptions,
    invoices,
    apiUsage,
    supportRequests,
    enterpriseLeads,
    changelog,
    auditEvents
  };
}

function togglePaymentProvider(db, adminUser, providerId, body, ipAddress = "") {
  const row = db.prepare("SELECT * FROM payment_providers WHERE id = ?").get(providerId);
  if (!row) return { error: "Provider not found.", status: 404 };
  const isEnabled = body.is_enabled !== undefined ? (body.is_enabled ? 1 : 0) : row.is_enabled;
  const accountVerified = body.account_verified !== undefined ? (body.account_verified ? 1 : 0) : row.account_verified;
  const mode = body.mode === "live" ? "live" : "test";

  db.prepare(`
    UPDATE payment_providers SET is_enabled = ?, account_verified = ?, mode = ?, updated_at = ? WHERE id = ?
  `).run(isEnabled, accountVerified, mode, nowIso(), providerId);

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.provider_updated",
    targetType: "payment_provider",
    targetId: providerId,
    metadata: { is_enabled: isEnabled, account_verified: accountVerified, mode },
    ipAddress
  });
  return { status: 200, provider: db.prepare("SELECT * FROM payment_providers WHERE id = ?").get(providerId) };
}

function toggleCurrency(db, adminUser, code, body, ipAddress = "") {
  const curCode = String(code || "").toUpperCase();
  const row = db.prepare("SELECT * FROM currencies WHERE code = ?").get(curCode);
  if (!row) return { error: "Currency not found.", status: 404 };
  const isActive = body.is_active ? 1 : 0;
  db.prepare("UPDATE currencies SET is_active = ? WHERE code = ?").run(isActive, curCode);
  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.currency_updated",
    targetType: "currency",
    targetId: curCode,
    metadata: { is_active: isActive },
    ipAddress
  });
  return { status: 200, currency: db.prepare("SELECT * FROM currencies WHERE code = ?").get(curCode) };
}

function createCoupon(db, adminUser, body, ipAddress = "") {
  const code = cleanString(body.code, 40).toUpperCase();
  const discountType = body.discount_type === "fixed" ? "fixed" : "percent";
  const discountValue = Math.max(1, Number(body.discount_value) || 0);
  const currencyCode = cleanString(body.currency_code, 8).toUpperCase() || "INR";
  const maxRedemptions = Math.max(0, Number(body.max_redemptions) || 0);
  if (code.length < 3) return { error: "Coupon code must be at least 3 characters.", status: 400 };
  if (discountType === "percent" && discountValue > 90) return { error: "Percent discount cannot exceed 90%.", status: 400 };

  const existing = db.prepare("SELECT id FROM coupons WHERE code = ?").get(code);
  if (existing) return { error: "Coupon code already exists.", status: 409 };

  const id = generateId("cpn");
  db.prepare(`
    INSERT INTO coupons (id, code, discount_type, discount_value, currency_code, max_redemptions, is_active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `).run(id, code, discountType, discountValue, currencyCode, maxRedemptions, nowIso());

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.coupon_created",
    targetType: "coupon",
    targetId: id,
    metadata: { code, discountType, discountValue },
    ipAddress
  });
  return { status: 201, coupon: db.prepare("SELECT * FROM coupons WHERE id = ?").get(id) };
}

function setCouponCampaignStatus(db, adminUser, couponId, status, ipAddress = "") {
  if (!["active", "paused", "deactivated"].includes(status)) {
    return { error: "Status must be active, paused, or deactivated.", status: 400 };
  }
  const coupon = db.prepare("SELECT * FROM coupons WHERE id = ? OR code = ?").get(couponId, String(couponId).toUpperCase());
  if (!coupon) return { error: "Coupon not found.", status: 404 };

  const isActive = status === "active" ? 1 : 0;
  db.prepare("UPDATE coupons SET campaign_status = ?, is_active = ? WHERE id = ?").run(status, isActive, coupon.id);

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: `admin.coupon_${status}`,
    targetType: "coupon",
    targetId: coupon.id,
    metadata: { code: coupon.code, campaign_status: status },
    ipAddress
  });

  return { status: 200, coupon: db.prepare("SELECT * FROM coupons WHERE id = ?").get(coupon.id) };
}

function createRelease(db, adminUser, body, ipAddress = "") {
  const version = cleanString(body.version, 32);
  const channel = ["stable", "lts", "security"].includes(body.channel) ? body.channel : "stable";
  const releaseNotes = cleanString(body.release_notes, 2000);
  const migrationNotes = cleanString(body.migration_notes, 1000);
  const dockerImage = cleanString(body.docker_image, 200) || `ghcr.io/suryathe44/archoncorex:${version}`;

  if (!version || releaseNotes.length < 5) {
    return { error: "Version and release notes are required.", status: 400 };
  }
  const existing = db.prepare("SELECT id FROM releases WHERE version = ?").get(version);
  if (existing) return { error: "Release version already exists.", status: 409 };

  const id = generateId("rel");
  const ts = nowIso();
  db.prepare(`
    INSERT INTO releases (id, version, channel, release_notes, migration_notes, docker_image, is_published, published_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, version, channel, releaseNotes, migrationNotes, dockerImage, ts, ts);

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.release_published",
    targetType: "release",
    targetId: id,
    metadata: { version, channel, dockerImage },
    ipAddress
  });
  return { status: 201, release: db.prepare("SELECT * FROM releases WHERE id = ?").get(id) };
}

function updateCouponEligiblePlans(db, adminUser, couponId, eligiblePlans, ipAddress = "") {
  const coupon = db.prepare("SELECT * FROM coupons WHERE id = ? OR code = ?").get(couponId, String(couponId).toUpperCase());
  if (!coupon) return { error: "Coupon not found.", status: 404 };
  const list = Array.isArray(eligiblePlans)
    ? eligiblePlans.map((s) => cleanString(s, 64)).filter(Boolean)
    : [];
  db.prepare("UPDATE coupons SET eligible_plans_json = ? WHERE id = ?").run(JSON.stringify(list), coupon.id);
  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.coupon_eligible_plans_updated",
    targetType: "coupon",
    targetId: coupon.id,
    metadata: { eligible_plans: list },
    ipAddress
  });
  return { status: 200, coupon: db.prepare("SELECT * FROM coupons WHERE id = ?").get(coupon.id) };
}

function approveEnterpriseDiscount(db, adminUser, leadId, ipAddress = "") {
  const lead = db.prepare("SELECT * FROM enterprise_leads WHERE id = ?").get(leadId);
  if (!lead) return { error: "Enterprise lead not found.", status: 404 };
  const ts = nowIso();
  db.prepare("UPDATE enterprise_leads SET discount_approved = 1, approved_by = ?, status = 'qualified', updated_at = ? WHERE id = ?")
    .run(adminUser.id, ts, lead.id);
  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.enterprise_discount_approved",
    targetType: "enterprise_lead",
    targetId: lead.id,
    metadata: { company: lead.company, email: lead.email },
    ipAddress
  });
  return { status: 200, lead: db.prepare("SELECT * FROM enterprise_leads WHERE id = ?").get(lead.id) };
}

function adminSetSubscriptionStatus(db, adminUser, subscriptionId, nextStatus, ipAddress = "") {
  if (!["active", "suspended", "cancelled"].includes(nextStatus)) {
    return { error: "Status must be active, suspended, or cancelled.", status: 400 };
  }
  const sub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(subscriptionId);
  if (!sub) return { error: "Subscription not found.", status: 404 };

  const ts = nowIso();
  const prev = sub.status;
  let periodStart = sub.current_period_start;
  let periodEnd = sub.current_period_end;
  if (nextStatus === "active" && (!periodEnd || new Date(periodEnd).getTime() <= Date.now())) {
    const days = sub.billing_cycle === "annual" ? 365 : 30;
    periodStart = ts;
    periodEnd = new Date(Date.now() + days * 86400_000).toISOString();
  }

  db.prepare(`
    UPDATE subscriptions SET status = ?, current_period_start = ?, current_period_end = ?, updated_at = ? WHERE id = ?
  `).run(nextStatus, periodStart, periodEnd, ts, sub.id);

  db.prepare(`
    INSERT INTO subscription_events (id, subscription_id, from_state, to_state, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(generateId("sev"), sub.id, prev, nextStatus, `Admin changed status to ${nextStatus}`, ts);

  const entStatus = nextStatus === "active" ? "active" : nextStatus === "suspended" ? "suspended" : "expired";
  db.prepare("UPDATE entitlements SET status = ?, valid_until = ?, updated_at = ? WHERE subscription_id = ?")
    .run(entStatus, periodEnd || null, ts, sub.id);

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: `admin.subscription_${nextStatus}`,
    targetType: "subscription",
    targetId: sub.id,
    metadata: { from: prev, to: nextStatus },
    ipAddress
  });

  return { status: 200, subscription: db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id) };
}

function adminChangeSubscriptionPlan(db, adminUser, subscriptionId, targetPlanSlug, ipAddress = "") {
  const sub = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(subscriptionId);
  if (!sub) return { error: "Subscription not found.", status: 404 };
  const plan = db.prepare("SELECT * FROM plans WHERE slug = ? OR id = ?").get(cleanString(targetPlanSlug, 64), cleanString(targetPlanSlug, 64));
  if (!plan) return { error: "Target plan not found.", status: 404 };

  const ts = nowIso();
  const prevPlanId = sub.plan_id;
  db.prepare("UPDATE subscriptions SET plan_id = ?, updated_at = ? WHERE id = ?").run(plan.id, ts, sub.id);
  db.prepare(`
    UPDATE entitlements SET plan_id = ?, api_limit_monthly = ?, max_agents = ?, max_users = ?, audit_retention_days = ?, updated_at = ?
    WHERE subscription_id = ?
  `).run(plan.id, plan.api_limit_monthly, plan.max_agents, plan.max_users, plan.audit_retention_days, ts, sub.id);

  db.prepare(`
    INSERT INTO subscription_events (id, subscription_id, from_state, to_state, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(generateId("sev"), sub.id, sub.status, sub.status, `Admin changed plan to ${plan.slug}`, ts);

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.subscription_plan_changed",
    targetType: "subscription",
    targetId: sub.id,
    metadata: { from_plan_id: prevPlanId, to_plan: plan.slug },
    ipAddress
  });

  return { status: 200, subscription: db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id) };
}

function getCustomerActivity(db, targetUserId) {
  const user = db.prepare("SELECT id, email, name, company, role, status, email_verified, created_at FROM users WHERE id = ?").get(targetUserId);
  if (!user) return { error: "Customer not found.", status: 404 };

  const orders = db.prepare("SELECT id, plan_id, billing_cycle, currency, total_minor, provider, delivery_model, status, delivery_status, created_at FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 25").all(user.id);
  const subscriptions = db.prepare("SELECT s.*, p.name AS plan_name FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.user_id = ? ORDER BY s.created_at DESC").all(user.id);
  const apiCalls = db.prepare("SELECT COUNT(*) AS count FROM api_usage_logs WHERE user_id = ?").get(user.id).count;
  const auditEvents = db.prepare("SELECT action, target_type, target_id, ip_address, created_at FROM audit_events WHERE actor_user_id = ? ORDER BY created_at DESC LIMIT 25").all(user.id);

  return { status: 200, user, orders, subscriptions, apiCalls, auditEvents };
}

function updatePlan(db, adminUser, planId, body, ipAddress = "") {
  const plan = db.prepare("SELECT * FROM plans WHERE id = ? OR slug = ?").get(planId, planId);
  if (!plan) return { error: "Plan not found.", status: 404 };

  const priceMonthly = body.price_monthly_inr !== undefined ? Math.max(0, Number(body.price_monthly_inr) || 0) : plan.price_monthly_inr;
  const priceAnnual = body.price_annual_inr !== undefined ? Math.max(0, Number(body.price_annual_inr) || 0) : plan.price_annual_inr;
  const apiLimit = body.api_limit_monthly !== undefined ? Math.max(0, Number(body.api_limit_monthly) || 0) : plan.api_limit_monthly;
  const maxAgents = body.max_agents !== undefined ? Math.max(1, Number(body.max_agents) || 1) : plan.max_agents;
  const maxUsers = body.max_users !== undefined ? Math.max(1, Number(body.max_users) || 1) : plan.max_users;
  const auditRetention = body.audit_retention_days !== undefined ? Math.max(1, Number(body.audit_retention_days) || 30) : plan.audit_retention_days;
  const priceRangeLabel = body.price_range_label !== undefined ? cleanString(body.price_range_label, 120) : plan.price_range_label;
  const supportLevel = body.support_level !== undefined ? cleanString(body.support_level, 120) : plan.support_level;
  const isActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : plan.is_active;

  db.prepare(`
    UPDATE plans
    SET price_monthly_inr = ?, price_annual_inr = ?, price_range_label = ?,
        api_limit_monthly = ?, max_agents = ?, max_users = ?,
        audit_retention_days = ?, support_level = ?, is_active = ?, updated_at = ?
    WHERE id = ?
  `).run(
    priceMonthly, priceAnnual, priceRangeLabel,
    apiLimit, maxAgents, maxUsers,
    auditRetention, supportLevel, isActive, nowIso(), plan.id
  );

  // Sync updated limits to active entitlements on this plan
  db.prepare(`
    UPDATE entitlements
    SET api_limit_monthly = ?, max_agents = ?, max_users = ?, audit_retention_days = ?, updated_at = ?
    WHERE plan_id = ? AND status IN ('active', 'trialing', 'grace_period')
  `).run(apiLimit, maxAgents, maxUsers, auditRetention, nowIso(), plan.id);

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.plan_updated",
    targetType: "plan",
    targetId: plan.id,
    metadata: { price_monthly_inr: priceMonthly, price_annual_inr: priceAnnual, api_limit_monthly: apiLimit },
    ipAddress
  });

  return { status: 200, plan: db.prepare("SELECT * FROM plans WHERE id = ?").get(plan.id) };
}

function setUserStatus(db, adminUser, targetUserId, status, ipAddress = "") {
  if (!["active", "suspended"].includes(status)) {
    return { error: "Invalid status.", status: 400 };
  }
  const target = db.prepare("SELECT * FROM users WHERE id = ?").get(targetUserId);
  if (!target) return { error: "User not found.", status: 404 };
  if (target.id === adminUser.id) {
    return { error: "Admins cannot suspend their own account.", status: 400 };
  }

  const ts = nowIso();
  db.prepare("UPDATE users SET status = ?, updated_at = ? WHERE id = ?").run(status, ts, target.id);
  if (status === "suspended") {
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(target.id);
    db.prepare("UPDATE subscriptions SET status = 'suspended', updated_at = ? WHERE user_id = ? AND status = 'active'")
      .run(ts, target.id);
  }

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: `admin.user_${status}`,
    targetType: "user",
    targetId: target.id,
    ipAddress
  });

  return { status: 200, userId: target.id, statusValue: status };
}

function updateSupportRequestStatus(db, adminUser, requestId, { status, admin_notes }, ipAddress = "") {
  if (!["open", "in_progress", "resolved", "closed"].includes(status)) {
    return { error: "Invalid support status.", status: 400 };
  }
  const existing = db.prepare("SELECT * FROM support_requests WHERE id = ?").get(requestId);
  if (!existing) return { error: "Support request not found.", status: 404 };

  db.prepare(`
    UPDATE support_requests SET status = ?, admin_notes = ?, updated_at = ? WHERE id = ?
  `).run(status, cleanString(admin_notes, 1000), nowIso(), requestId);

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.support_updated",
    targetType: "support_request",
    targetId: requestId,
    metadata: { status },
    ipAddress
  });

  return { status: 200, request: db.prepare("SELECT * FROM support_requests WHERE id = ?").get(requestId) };
}

function createEnterpriseLead(db, body, ipAddress = "") {
  const name = cleanString(body.name, 120);
  const email = cleanString(body.email, 254).toLowerCase();
  const company = cleanString(body.company, 140);
  const roleTitle = cleanString(body.role_title, 120);
  const inquiryType = ["demo", "custom_pricing", "security_questionnaire", "integration"].includes(body.inquiry_type)
    ? body.inquiry_type
    : "demo";
  const deploymentReq = cleanString(body.deployment_req, 300);
  const integrationReq = cleanString(body.integration_req, 300);
  const agentScale = cleanString(body.agent_scale, 80);
  const message = cleanString(body.message, 2000);

  if (name.length < 2) return { error: "Name is required.", status: 400 };
  if (!isValidEmail(email)) return { error: "Valid work email is required.", status: 400 };
  if (company.length < 2) return { error: "Company name is required.", status: 400 };
  if (message.length < 10) return { error: "Please provide at least 10 characters of context.", status: 400 };

  const id = generateId("ent");
  const ts = nowIso();
  db.prepare(`
    INSERT INTO enterprise_leads (
      id, name, email, company, role_title, inquiry_type,
      deployment_req, integration_req, agent_scale, message, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)
  `).run(id, name, email, company, roleTitle, inquiryType, deploymentReq, integrationReq, agentScale, message, ts, ts);

  recordAudit(db, {
    actorEmail: email,
    action: "enterprise.lead_submitted",
    targetType: "enterprise_lead",
    targetId: id,
    metadata: { company, inquiry_type: inquiryType },
    ipAddress
  });

  return { status: 201, lead: db.prepare("SELECT * FROM enterprise_leads WHERE id = ?").get(id) };
}

function createChangelogEntry(db, adminUser, body, ipAddress = "") {
  const version = cleanString(body.version, 40);
  const title = cleanString(body.title, 180);
  const category = ["feature", "security", "bugfix", "announcement"].includes(body.category)
    ? body.category
    : "announcement";
  const summary = cleanString(body.summary, 400);
  const details = cleanString(body.details, 2000);

  if (!version || title.length < 3 || summary.length < 5) {
    return { error: "Version, title, and summary are required.", status: 400 };
  }

  const id = generateId("chg");
  const ts = nowIso();
  db.prepare(`
    INSERT INTO changelog_entries (id, version, title, category, summary, details, is_published, published_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, version, title, category, summary, details, ts, ts);

  recordAudit(db, {
    actorUserId: adminUser.id,
    actorEmail: adminUser.email,
    action: "admin.changelog_published",
    targetType: "changelog",
    targetId: id,
    metadata: { version, category },
    ipAddress
  });

  return { status: 201, entry: db.prepare("SELECT * FROM changelog_entries WHERE id = ?").get(id) };
}

module.exports = {
  getAdminOverview,
  updatePlan,
  setUserStatus,
  updateSupportRequestStatus,
  createEnterpriseLead,
  createChangelogEntry,
  togglePaymentProvider,
  toggleCurrency,
  createCoupon,
  setCouponCampaignStatus,
  createRelease,
  updateCouponEligiblePlans,
  approveEnterpriseDiscount,
  adminSetSubscriptionStatus,
  adminChangeSubscriptionPlan,
  getCustomerActivity
};
