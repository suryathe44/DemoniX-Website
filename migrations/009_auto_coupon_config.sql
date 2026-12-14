-- 009_auto_coupon_config.sql: Automatic coupon config, eligible plans & enterprise discount approval

ALTER TABLE coupons ADD COLUMN auto_apply INTEGER NOT NULL DEFAULT 0;
ALTER TABLE coupons ADD COLUMN eligible_plans_json TEXT NOT NULL DEFAULT '["developer","startup-team","business","business-plus"]';

ALTER TABLE enterprise_leads ADD COLUMN discount_approved INTEGER NOT NULL DEFAULT 0;
ALTER TABLE enterprise_leads ADD COLUMN approved_by TEXT;
