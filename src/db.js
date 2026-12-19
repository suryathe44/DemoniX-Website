"use strict";

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { generateId, hashPassword, nowIso } = require("./security");

const DEFAULT_PLANS = [
  {
    id: "plan_developer",
    slug: "developer",
    name: "Developer",
    tagline: "For solo builders & security researchers testing deterministic agent guardrails.",
    price_monthly_inr: 1999,
    price_annual_inr: 19990,
    price_range_label: "₹1,999/month (proposed)",
    is_custom_pricing: 0,
    is_active: 1,
    api_limit_monthly: 50000,
    max_agents: 3,
    max_users: 1,
    dashboard_access: "SOC Dashboard + Policy Simulator",
    audit_retention_days: 30,
    approval_workflows: "Single-approver queue (TTL 300s)",
    support_level: "Community & Email (48h SLA)",
    deployment_options: "Local Docker / Cloud Gateway",
    includes_standard_updates: 1,
    features_json: JSON.stringify([
      "Default-deny policy enforcement (YAML)",
      "Persistent taint tracking & DLP scanning",
      "Tamper-evident SHA-256 audit log",
      "Bionic + Qwen3-4B local LLM adapter",
      "Standard product updates included"
    ]),
    sort_order: 1
  },
  {
    id: "plan_startup_team",
    slug: "startup-team",
    name: "Startup Team",
    tagline: "For product teams running multi-agent workflows with human-in-the-loop controls.",
    price_monthly_inr: 9999,
    price_annual_inr: 99990,
    price_range_label: "₹9,999/month (proposed)",
    is_custom_pricing: 0,
    is_active: 1,
    api_limit_monthly: 500000,
    max_agents: 25,
    max_users: 10,
    dashboard_access: "Full SOC Console + Agent Monitoring",
    audit_retention_days: 90,
    approval_workflows: "Policy-version-bound multi-user approvals",
    support_level: "Priority Email & Issue Triage (24h SLA)",
    deployment_options: "Managed Cloud / Self-hosted Docker Compose",
    includes_standard_updates: 1,
    features_json: JSON.stringify([
      "Everything in Developer, plus 25 agents",
      "MCP JSON-RPC 2.0 security gateway",
      "PBKDF2 + Fernet encrypted credential vault",
      "Audit log export (JSON / CSV) & chain verification",
      "Standard product updates included"
    ]),
    sort_order: 2
  },
  {
    id: "plan_business",
    slug: "business",
    name: "Business",
    tagline: "For scaling organizations requiring high-volume enforcement and extended retention.",
    price_monthly_inr: 25000,
    price_annual_inr: 250000,
    price_range_label: "₹25,000/month (proposed)",
    is_custom_pricing: 0,
    is_active: 1,
    api_limit_monthly: 2500000,
    max_agents: 100,
    max_users: 50,
    dashboard_access: "Full SOC + Real-time Burst Detection",
    audit_retention_days: 365,
    approval_workflows: "Multi-stage approvals & admin taint overrides",
    support_level: "Dedicated Engineering Channel (8h SLA)",
    deployment_options: "Private VPC / On-Prem Docker",
    includes_standard_updates: 1,
    features_json: JSON.stringify([
      "Up to 100 agents & 50 team members",
      "365-day tamper-evident audit retention",
      "Custom DLP regex & domain allowlist rules",
      "Per-agent & per-session policy overrides",
      "Standard product updates included"
    ]),
    sort_order: 3
  },
  {
    id: "plan_enterprise",
    slug: "enterprise",
    name: "Enterprise",
    tagline: "Custom annual licensing, dedicated infrastructure, and tailored integrations.",
    price_monthly_inr: 0,
    price_annual_inr: 0,
    price_range_label: "Custom annual pricing",
    is_custom_pricing: 1,
    is_active: 1,
    api_limit_monthly: 10000000,
    max_agents: 1000,
    max_users: 500,
    dashboard_access: "Dedicated SOC + Custom Telemetry Hooks",
    audit_retention_days: 730,
    approval_workflows: "Custom approval routing & RBAC",
    support_level: "Dedicated Architect & Custom SLA",
    deployment_options: "Dedicated Single-Tenant / Air-Gapped",
    includes_standard_updates: 1,
    features_json: JSON.stringify([
      "Custom annual contract & volume limits",
      "Dedicated infrastructure (separately priced)",
      "Custom integrations & professional services",
      "Architecture & security questionnaire walkthrough",
      "Standard product updates included"
    ]),
    sort_order: 4
  }
];

const DEFAULT_CHANGELOG = [
  {
    id: "chg_v210",
    version: "v2.1.0",
    title: "ArchonCoreX V2.1 Policy Simulator, Decision Traces & Bionic Local AI",
    category: "feature",
    summary: "Added dry-run Policy Simulator (/v1/policy/simulate), structured decision traces, and OpenAI-compatible Local AI Playground for Bionic + Qwen3-4B.",
    details: "Test custom YAML policies before deployment, inspect triggered_rules without mutating state, and route local LM Studio / Ollama models through deterministic tool-call enforcement.",
    published_at: "2026-12-01T10:00:00.000Z"
  },
  {
    id: "chg_v204",
    version: "v2.0.4",
    title: "DNS-Pinned SSRF Defense & Atomic Single-Use Approvals",
    category: "security",
    summary: "Hardened HTTP connector against DNS rebinding and bound approval tokens to SHA-256 payload hashes and policy versions.",
    details: "Enforces private IP blocking on http_get/http_post, disables unsafe redirects by default, and invalidates pending approvals if policy_version changes.",
    published_at: "2026-11-18T10:00:00.000Z"
  },
  {
    id: "chg_v202",
    version: "v2.0.2",
    title: "MCP JSON-RPC 2.0 Security Gateway & Taint Propagation Fix",
    category: "bugfix",
    summary: "Resolved edge case where chained MCP tool calls needed stricter session taint propagation checks before outbound connectors.",
    details: "All /v1/mcp/tools/call invocations now inherit active session taint state and validate strict allowlisted schemas.",
    published_at: "2026-11-05T10:00:00.000Z"
  },
  {
    id: "chg_portal_launch",
    version: "v2.1.1",
    title: "DemoniX SaaS Customer Portal & License Key Management",
    category: "announcement",
    summary: "Launched self-service subscriptions, API key lifecycle management, and invoice tracking for ArchonCoreX pilot customers.",
    details: "Active subscriptions include all standard ArchonCoreX product updates at no additional upgrade charge.",
    published_at: "2026-12-13T10:00:00.000Z"
  }
];

function createDatabase(dbPath = process.env.DATABASE_PATH || path.join(__dirname, "..", "data", "demonix.db")) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  if (dbPath !== ":memory:") {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
    } catch {
      // Concurrent worker may already be setting WAL mode
    }
  }
  runMigrations(db);
  seedDefaults(db);
  return db;
}

function runMigrations(db) {
  const migrationsDir = path.join(__dirname, "..", "migrations");
  if (!fs.existsSync(migrationsDir)) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const already = db.prepare("SELECT version FROM schema_migrations WHERE version = ?").get(file);
      if (!already) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
        db.exec(sql);
        db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(file, nowIso());
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
}

function seedDefaults(db) {
  const ts = nowIso();
  const planCount = db.prepare("SELECT COUNT(*) AS count FROM plans").get().count;
  if (planCount === 0) {
    const insertPlan = db.prepare(`
      INSERT INTO plans (
        id, slug, name, tagline, price_monthly_inr, price_annual_inr, price_range_label,
        is_custom_pricing, is_active, api_limit_monthly, max_agents, max_users,
        dashboard_access, audit_retention_days, approval_workflows, support_level,
        deployment_options, includes_standard_updates, features_json, sort_order, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const p of DEFAULT_PLANS) {
      insertPlan.run(
        p.id, p.slug, p.name, p.tagline, p.price_monthly_inr, p.price_annual_inr, p.price_range_label,
        p.is_custom_pricing, p.is_active, p.api_limit_monthly, p.max_agents, p.max_users,
        p.dashboard_access, p.audit_retention_days, p.approval_workflows, p.support_level,
        p.deployment_options, p.includes_standard_updates, p.features_json, p.sort_order, ts
      );
    }
  }

  const chgCount = db.prepare("SELECT COUNT(*) AS count FROM changelog_entries").get().count;
  if (chgCount === 0) {
    const insertChg = db.prepare(`
      INSERT INTO changelog_entries (id, version, title, category, summary, details, is_published, published_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);
    for (const c of DEFAULT_CHANGELOG) {
      insertChg.run(c.id, c.version, c.title, c.category, c.summary, c.details, c.published_at, ts);
    }
  }

  const adminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || "";
  if (adminEmail && adminPassword) {
    // Ensure ONLY the configured ADMIN_EMAIL holds the admin role
    db.prepare("UPDATE users SET role = 'customer' WHERE role = 'admin' AND email != ?").run(adminEmail);

    const existingAdmin = db.prepare("SELECT id FROM users WHERE email = ?").get(adminEmail);
    if (!existingAdmin) {
      db.prepare(`
        INSERT INTO users (
          id, email, name, company, password_hash, role, status, email_verified, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'admin', 'active', 1, ?, ?)
      `).run(
        generateId("usr"),
        adminEmail,
        process.env.ADMIN_NAME || "DemoniX Admin",
        "DemoniX",
        hashPassword(adminPassword),
        ts,
        ts
      );
    } else {
      db.prepare(`
        UPDATE users SET password_hash = ?, role = 'admin', status = 'active', email_verified = 1, updated_at = ?
        WHERE id = ?
      `).run(hashPassword(adminPassword), ts, existingAdmin.id);
    }
  }

  // Seed Unified Billing entities (products, currencies, payment_providers, coupons, currency prices)
  if (db.prepare("SELECT COUNT(*) AS count FROM products").get().count === 0) {
    db.prepare(`
      INSERT INTO products (id, slug, name, tagline, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run(
      "prod_archoncorex",
      "archoncorex",
      "ArchonCoreX",
      "AI Agent Security & Deterministic Authorization Platform",
      ts,
      ts
    );
  }

  if (db.prepare("SELECT COUNT(*) AS count FROM currencies").get().count === 0) {
    const insCur = db.prepare(`
      INSERT INTO currencies (code, name, symbol, minor_unit_factor, is_active, razorpay_supported, stripe_supported)
      VALUES (?, ?, ?, 100, 1, ?, ?)
    `);
    insCur.run("INR", "Indian Rupee", "₹", 1, 1);
    insCur.run("USD", "US Dollar", "$", 0, 1);
    insCur.run("EUR", "Euro", "€", 0, 1);
    insCur.run("GBP", "British Pound", "£", 0, 1);
  }

  if (db.prepare("SELECT COUNT(*) AS count FROM payment_providers").get().count === 0) {
    const insProv = db.prepare(`
      INSERT INTO payment_providers (id, name, is_enabled, mode, account_verified, supported_currencies_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insProv.run("razorpay", "Razorpay", 1, process.env.PAYMENT_MODE === "live" ? "live" : "test", 1, JSON.stringify(["INR"]), ts);
    const stripeVerified = process.env.STRIPE_ACCOUNT_VERIFIED === "true" ? 1 : 0;
    insProv.run("stripe", "Stripe", stripeVerified, "test", stripeVerified, JSON.stringify(["USD", "EUR", "GBP", "INR"]), ts);
    const paypalVerified = process.env.PAYPAL_ACCOUNT_VERIFIED === "true" ? 1 : 0;
    const paypalMode = (process.env.PAYPAL_MODE || process.env.PAYPAL_ENVIRONMENT || "sandbox").toLowerCase() === "live" ? "live" : "test";
    insProv.run("paypal", "PayPal", paypalVerified, paypalMode, paypalVerified, JSON.stringify(["USD", "EUR", "GBP"]), ts);
    const upiEnabled = process.env.DIRECT_UPI_ID ? 1 : 0;
    insProv.run("direct_upi", "Direct UPI (QR + UTR)", upiEnabled, "live", upiEnabled, JSON.stringify(["INR"]), ts);
    const dodoEnv = (process.env.DODO_ENVIRONMENT || "test_mode").toLowerCase();
    const dodoMode = dodoEnv === "live_mode" || dodoEnv === "live" ? "live" : "test";
    const dodoVerified = (process.env.DODO_ACCOUNT_VERIFIED === "true" || Boolean(process.env.DODO_PAYMENTS_API_KEY)) ? 1 : 0;
    insProv.run("dodo", "Dodo Payments", dodoVerified, dodoMode, dodoVerified, JSON.stringify(["USD", "EUR", "GBP", "INR"]), ts);
  } else {
    const paypalMode = (process.env.PAYPAL_MODE || process.env.PAYPAL_ENVIRONMENT || "sandbox").toLowerCase() === "live" ? "live" : "test";
    const hasPaypal = db.prepare("SELECT id, mode FROM payment_providers WHERE id = 'paypal'").get();
    if (!hasPaypal) {
      const paypalVerified = process.env.PAYPAL_ACCOUNT_VERIFIED === "true" ? 1 : 0;
      db.prepare(`
        INSERT INTO payment_providers (id, name, is_enabled, mode, account_verified, supported_currencies_json, updated_at)
        VALUES ('paypal', 'PayPal', ?, ?, ?, ?, ?)
      `).run(paypalVerified, paypalMode, paypalVerified, JSON.stringify(["USD", "EUR", "GBP"]), ts);
    } else if (hasPaypal.mode !== paypalMode) {
      db.prepare("UPDATE payment_providers SET mode = ?, updated_at = ? WHERE id = 'paypal'").run(paypalMode, ts);
    }
    const hasUpi = db.prepare("SELECT id FROM payment_providers WHERE id = 'direct_upi'").get();
    if (!hasUpi) {
      const upiEnabled = process.env.DIRECT_UPI_ID ? 1 : 0;
      db.prepare(`
        INSERT INTO payment_providers (id, name, is_enabled, mode, account_verified, supported_currencies_json, updated_at)
        VALUES ('direct_upi', 'Direct UPI (QR + UTR)', ?, 'live', ?, ?, ?)
      `).run(upiEnabled, upiEnabled, JSON.stringify(["INR"]), ts);
    }
    const dodoEnv = (process.env.DODO_ENVIRONMENT || "test_mode").toLowerCase();
    const dodoMode = dodoEnv === "live_mode" || dodoEnv === "live" ? "live" : "test";
    const hasDodo = db.prepare("SELECT id, mode, is_enabled FROM payment_providers WHERE id = 'dodo'").get();
    if (!hasDodo) {
      const dodoVerified = (process.env.DODO_ACCOUNT_VERIFIED === "true" || Boolean(process.env.DODO_PAYMENTS_API_KEY)) ? 1 : 0;
      db.prepare(`
        INSERT INTO payment_providers (id, name, is_enabled, mode, account_verified, supported_currencies_json, updated_at)
        VALUES ('dodo', 'Dodo Payments', ?, ?, ?, ?, ?)
      `).run(dodoVerified, dodoMode, dodoVerified, JSON.stringify(["USD", "EUR", "GBP", "INR"]), ts);
    } else if (hasDodo.mode !== dodoMode) {
      db.prepare("UPDATE payment_providers SET mode = ?, updated_at = ? WHERE id = 'dodo'").run(dodoMode, ts);
    }
  }

  // Seed multi-currency pricing JSON on plans if empty
  const currencyMatrix = {
    developer: { USD: { monthly: 25, annual: 250 }, EUR: { monthly: 23, annual: 230 }, GBP: { monthly: 20, annual: 200 } },
    "startup-team": { USD: { monthly: 120, annual: 1200 }, EUR: { monthly: 110, annual: 1100 }, GBP: { monthly: 95, annual: 950 } },
    business: { USD: { monthly: 420, annual: 4200 }, EUR: { monthly: 390, annual: 3900 }, GBP: { monthly: 330, annual: 3300 } }
  };
  for (const [slug, prices] of Object.entries(currencyMatrix)) {
    const row = db.prepare("SELECT currency_prices_json FROM plans WHERE slug = ?").get(slug);
    if (row && (!row.currency_prices_json || row.currency_prices_json === "{}")) {
      db.prepare("UPDATE plans SET currency_prices_json = ? WHERE slug = ?").run(JSON.stringify(prices), slug);
    }
  }

  if (db.prepare("SELECT COUNT(*) AS count FROM coupons").get().count === 0) {
    db.prepare(`
      INSERT INTO coupons (id, code, discount_type, discount_value, currency_code, max_redemptions, is_active, created_at)
      VALUES (?, 'PILOT20', 'percent', 20, 'INR', 100, 1, ?)
    `).run("cpn_pilot20", ts);
  }

  // Seed Business Plus plan if not present
  if (!db.prepare("SELECT id FROM plans WHERE slug = 'business-plus'").get()) {
    db.prepare(`
      INSERT INTO plans (
        id, slug, name, tagline, price_monthly_inr, price_annual_inr, price_range_label,
        is_custom_pricing, is_active, api_limit_monthly, max_agents, max_users,
        dashboard_access, audit_retention_days, approval_workflows, support_level,
        deployment_options, includes_standard_updates, features_json, currency_prices_json, sort_order, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      "plan_business_plus",
      "business-plus",
      "Business Plus",
      "High-throughput multi-region agent governance with extended compliance retention.",
      50000,
      500000,
      "₹50,000/month (proposed)",
      5000000,
      250,
      100,
      "Full SOC + Multi-Cluster Telemetry",
      540,
      "Multi-stage approvals & policy-version locks",
      "Dedicated Security Engineer (4h SLA)",
      "Private VPC / Dedicated Cluster",
      JSON.stringify([
        "Up to 250 agents & 100 team members",
        "5,000,000 API calls / month",
        "540-day tamper-evident audit retention",
        "Custom DLP & MCP gateway policies",
        "Standard product updates included"
      ]),
      JSON.stringify({ USD: { monthly: 600, annual: 6000 }, EUR: { monthly: 550, annual: 5500 }, GBP: { monthly: 475, annual: 4750 } }),
      4,
      ts
    );
    db.prepare("UPDATE plans SET sort_order = 5 WHERE slug = 'enterprise'").run();
  }

  // Seed DEMONIX75 Founding Customer Campaign (75% off first period, max 15 successful redemptions)
  if (!db.prepare("SELECT id FROM coupons WHERE code = 'DEMONIX75'").get()) {
    db.prepare(`
      INSERT INTO coupons (
        id, code, discount_type, discount_value, currency_code, max_redemptions,
        is_active, campaign_status, first_period_only, requires_verified_user, created_at
      ) VALUES (?, 'DEMONIX75', 'percent', 75, 'INR', 15, 1, 'active', 1, 1, ?)
    `).run("cpn_demonix75", ts);
  }
  try {
    db.prepare(`
      UPDATE coupons SET auto_apply = 1, eligible_plans_json = ? WHERE code = 'DEMONIX75'
    `).run(JSON.stringify(["developer", "startup-team", "business", "business-plus"]));
  } catch {
    // auto_apply added in 009
  }

  // Align Business plan base price (₹25,000/mo) and allowed_delivery_models_json
  const deliveryMap = {
    developer: ["hosted_saas"],
    "startup-team": ["hosted_saas", "self_hosted"],
    business: ["hosted_saas", "self_hosted", "hybrid"],
    "business-plus": ["hosted_saas", "self_hosted", "hybrid"],
    enterprise: ["hosted_saas", "self_hosted", "hybrid"]
  };
  for (const [slug, models] of Object.entries(deliveryMap)) {
    db.prepare("UPDATE plans SET allowed_delivery_models_json = ? WHERE slug = ?").run(JSON.stringify(models), slug);
  }
  const biz = db.prepare("SELECT price_monthly_inr, price_range_label FROM plans WHERE slug = 'business'").get();
  if (biz && biz.price_monthly_inr === 35000 && biz.price_range_label.includes("₹25,000–₹50,000")) {
    db.prepare("UPDATE plans SET price_monthly_inr = 25000, price_annual_inr = 250000, price_range_label = '₹25,000/month (proposed)' WHERE slug = 'business'").run();
  }

  // Seed initial ArchonCoreX self-hosted release if releases table exists and is empty
  try {
    if (db.prepare("SELECT COUNT(*) AS count FROM releases").get().count === 0) {
      db.prepare(`
        INSERT INTO releases (id, version, channel, release_notes, migration_notes, docker_image, is_published, published_at, created_at)
        VALUES (?, 'v2.1.1', 'stable', ?, ?, 'ghcr.io/suryathe44/archoncorex:v2.1.1', 1, ?, ?)
      `).run(
        "rel_v211",
        "ArchonCoreX V2.1.1 with Policy Simulator, SHA-256 hash-chained audit logs, Bionic Qwen3-4B local AI adapter, and Ed25519 offline/online licence verification.",
        "Run docker compose pull && docker compose up -d; SQLite migrations apply automatically on startup.",
        ts,
        ts
      );
    }
  } catch {
    // releases table added by 007 migration
  }
}

function recordAudit(db, { actorUserId = null, actorEmail = "", action, targetType = "", targetId = "", metadata = {}, ipAddress = "" }) {
  db.prepare(`
    INSERT INTO audit_events (id, actor_user_id, actor_email, action, target_type, target_id, metadata_json, ip_address, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    generateId("aud"),
    actorUserId,
    actorEmail,
    action,
    targetType,
    targetId,
    JSON.stringify(metadata || {}),
    ipAddress,
    nowIso()
  );
}

module.exports = {
  createDatabase,
  runMigrations,
  seedDefaults,
  recordAudit
};
