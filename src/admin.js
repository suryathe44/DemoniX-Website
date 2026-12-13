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

  return {
    customers,
    subscriptions,
    plans,
    payments,
    invoices,
    apiUsage,
    supportRequests,
    enterpriseLeads,
    changelog,
    auditEvents
  };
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
  createChangelogEntry
};
