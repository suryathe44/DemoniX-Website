-- 004_demonix75_campaign.sql: Founding Customer Campaign (DEMONIX75) & Coupon Redemptions

ALTER TABLE coupons ADD COLUMN campaign_status TEXT NOT NULL DEFAULT 'active' CHECK (campaign_status IN ('active', 'paused', 'deactivated'));
ALTER TABLE coupons ADD COLUMN first_period_only INTEGER NOT NULL DEFAULT 1;
ALTER TABLE coupons ADD COLUMN requires_verified_user INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id TEXT PRIMARY KEY,
  coupon_id TEXT NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  plan_slug TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'succeeded', 'released')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(coupon_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_status ON coupon_redemptions(coupon_id, status);
