-- 009_dodo_provider.sql: Extend CHECK constraints to support 'dodo' (Dodo Payments)

PRAGMA foreign_keys = OFF;

CREATE TABLE orders_v9 (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id),
  plan_id TEXT NOT NULL REFERENCES plans(id),
  billing_cycle TEXT NOT NULL CHECK (billing_cycle IN ('monthly', 'annual')),
  currency TEXT NOT NULL DEFAULT 'INR',
  subtotal_minor INTEGER NOT NULL,
  discount_minor INTEGER NOT NULL DEFAULT 0,
  tax_minor INTEGER NOT NULL DEFAULT 0,
  total_minor INTEGER NOT NULL,
  coupon_id TEXT REFERENCES coupons(id),
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'paypal', 'direct_upi', 'dodo')),
  provider_order_id TEXT UNIQUE,
  provider_checkout_url TEXT NOT NULL DEFAULT '',
  utr_number TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('created', 'pending', 'pending_verification', 'paid', 'failed', 'expired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivery_model TEXT NOT NULL DEFAULT 'hosted_saas' CHECK (delivery_model IN ('hosted_saas', 'self_hosted', 'hybrid')),
  organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'provisioning', 'delivered', 'provisioning_failed'))
);
INSERT INTO orders_v9 (
  id, idempotency_key, user_id, product_id, plan_id, billing_cycle, currency,
  subtotal_minor, discount_minor, tax_minor, total_minor, coupon_id,
  provider, provider_order_id, provider_checkout_url, utr_number, status, created_at, updated_at,
  delivery_model, organization_id, delivery_status
)
SELECT
  id, idempotency_key, user_id, product_id, plan_id, billing_cycle, currency,
  subtotal_minor, discount_minor, tax_minor, total_minor, coupon_id,
  provider, provider_order_id, provider_checkout_url, utr_number, status, created_at, updated_at,
  delivery_model, organization_id, delivery_status
FROM orders;
DROP TABLE orders;
ALTER TABLE orders_v9 RENAME TO orders;
CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id);

CREATE TABLE transactions_v9 (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'paypal', 'direct_upi', 'dodo')),
  provider_payment_id TEXT,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL CHECK (status IN ('created', 'authorized', 'captured', 'failed', 'refunded')),
  failure_reason TEXT NOT NULL DEFAULT '',
  verified_via_webhook INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, provider_payment_id)
);
INSERT INTO transactions_v9 SELECT * FROM transactions;
DROP TABLE transactions;
ALTER TABLE transactions_v9 RENAME TO transactions;
CREATE INDEX IF NOT EXISTS idx_transactions_order_id ON transactions(order_id);

CREATE TABLE subscriptions_v9 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL DEFAULT 'prod_archoncorex',
  plan_id TEXT NOT NULL REFERENCES plans(id),
  billing_cycle TEXT NOT NULL CHECK (billing_cycle IN ('monthly', 'annual')),
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL CHECK (status IN ('pending', 'trialing', 'active', 'past_due', 'paused', 'cancelled', 'expired', 'suspended')),
  gateway TEXT NOT NULL CHECK (gateway IN ('razorpay', 'stripe', 'paypal', 'direct_upi', 'dodo')),
  gateway_subscription_id TEXT,
  current_period_start TEXT,
  current_period_end TEXT,
  trial_ends_at TEXT,
  grace_until TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  auto_renew INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivery_model TEXT NOT NULL DEFAULT 'hosted_saas' CHECK (delivery_model IN ('hosted_saas', 'self_hosted', 'hybrid')),
  organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL
);
INSERT INTO subscriptions_v9 (
  id, user_id, product_id, plan_id, billing_cycle, currency, status, gateway, gateway_subscription_id,
  current_period_start, current_period_end, trial_ends_at, grace_until, cancel_at_period_end, auto_renew,
  created_at, updated_at, delivery_model, organization_id
)
SELECT
  id, user_id, product_id, plan_id, billing_cycle, currency, status, gateway, gateway_subscription_id,
  current_period_start, current_period_end, trial_ends_at, grace_until, cancel_at_period_end, auto_renew,
  created_at, updated_at, delivery_model, organization_id
FROM subscriptions;
DROP TABLE subscriptions;
ALTER TABLE subscriptions_v9 RENAME TO subscriptions;
CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);

CREATE TABLE webhook_events_v9 (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'paypal', 'direct_upi', 'dodo')),
  provider_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
  error_message TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL,
  processed_at TEXT,
  UNIQUE(provider, provider_event_id)
);
INSERT INTO webhook_events_v9 SELECT * FROM webhook_events;
DROP TABLE webhook_events;
ALTER TABLE webhook_events_v9 RENAME TO webhook_events;
CREATE INDEX IF NOT EXISTS idx_webhook_events_provider ON webhook_events(provider, provider_event_id);

CREATE TABLE refunds_v9 (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'paypal', 'direct_upi', 'dodo')),
  provider_refund_id TEXT,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested', 'approved', 'processing', 'completed', 'rejected', 'failed')),
  requested_by TEXT NOT NULL,
  reviewed_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO refunds_v9 SELECT * FROM refunds;
DROP TABLE refunds;
ALTER TABLE refunds_v9 RENAME TO refunds;
CREATE INDEX IF NOT EXISTS idx_refunds_user_id ON refunds(user_id);

CREATE TABLE payments_v9 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  gateway TEXT NOT NULL CHECK (gateway IN ('razorpay', 'stripe', 'paypal', 'direct_upi', 'dodo')),
  gateway_order_id TEXT NOT NULL UNIQUE,
  gateway_payment_id TEXT,
  amount_inr INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL CHECK (status IN ('created', 'authorized', 'captured', 'failed', 'refunded')),
  failure_reason TEXT NOT NULL DEFAULT '',
  refund_status TEXT NOT NULL DEFAULT 'none' CHECK (refund_status IN ('none', 'requested', 'processed', 'failed')),
  verified_via_webhook INTEGER NOT NULL DEFAULT 0,
  raw_event_type TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO payments_v9 SELECT * FROM payments;
DROP TABLE payments;
ALTER TABLE payments_v9 RENAME TO payments;
CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id);

PRAGMA foreign_keys = ON;
