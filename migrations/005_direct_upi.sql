-- 005_direct_upi.sql: Support Direct UPI (QR + UTR + Admin 1-click verification)

PRAGMA foreign_keys = OFF;

CREATE TABLE orders_v5 (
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
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'paypal', 'direct_upi')),
  provider_order_id TEXT UNIQUE,
  provider_checkout_url TEXT NOT NULL DEFAULT '',
  utr_number TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('created', 'pending', 'pending_verification', 'paid', 'failed', 'expired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO orders_v5 (
  id, idempotency_key, user_id, product_id, plan_id, billing_cycle, currency,
  subtotal_minor, discount_minor, tax_minor, total_minor, coupon_id,
  provider, provider_order_id, provider_checkout_url, status, created_at, updated_at
)
SELECT
  id, idempotency_key, user_id, product_id, plan_id, billing_cycle, currency,
  subtotal_minor, discount_minor, tax_minor, total_minor, coupon_id,
  provider, provider_order_id, provider_checkout_url, status, created_at, updated_at
FROM orders;
DROP TABLE orders;
ALTER TABLE orders_v5 RENAME TO orders;
CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id);

CREATE TABLE transactions_v5 (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'paypal', 'direct_upi')),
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
INSERT INTO transactions_v5 SELECT * FROM transactions;
DROP TABLE transactions;
ALTER TABLE transactions_v5 RENAME TO transactions;
CREATE INDEX IF NOT EXISTS idx_transactions_order_id ON transactions(order_id);

CREATE TABLE subscriptions_v5 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL DEFAULT 'prod_archoncorex',
  plan_id TEXT NOT NULL REFERENCES plans(id),
  billing_cycle TEXT NOT NULL CHECK (billing_cycle IN ('monthly', 'annual')),
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL CHECK (status IN ('pending', 'trialing', 'active', 'past_due', 'paused', 'cancelled', 'expired', 'suspended')),
  gateway TEXT NOT NULL CHECK (gateway IN ('razorpay', 'stripe', 'paypal', 'direct_upi')),
  gateway_subscription_id TEXT,
  current_period_start TEXT,
  current_period_end TEXT,
  trial_ends_at TEXT,
  grace_until TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  auto_renew INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO subscriptions_v5 SELECT * FROM subscriptions;
DROP TABLE subscriptions;
ALTER TABLE subscriptions_v5 RENAME TO subscriptions;
CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);

CREATE TABLE payments_v5 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  gateway TEXT NOT NULL CHECK (gateway IN ('razorpay', 'stripe', 'paypal', 'direct_upi')),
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
INSERT INTO payments_v5 SELECT * FROM payments;
DROP TABLE payments;
ALTER TABLE payments_v5 RENAME TO payments;
CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id);

PRAGMA foreign_keys = ON;
