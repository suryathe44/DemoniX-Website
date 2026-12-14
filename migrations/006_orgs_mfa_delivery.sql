-- 006_orgs_mfa_delivery.sql: Organizations, 5-Role RBAC, Team Invitations, TOTP MFA & Delivery Models

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  billing_email TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'IN',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS organization_members (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('Owner', 'Administrator', 'Developer', 'Security Analyst', 'Viewer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL,
  UNIQUE(organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS team_invitations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('Owner', 'Administrator', 'Developer', 'Security Analyst', 'Viewer')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_mfa (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  totp_secret_enc TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  recovery_codes_json TEXT NOT NULL DEFAULT '[]',
  verified_at TEXT,
  updated_at TEXT NOT NULL
);

ALTER TABLE sessions ADD COLUMN mfa_verified INTEGER NOT NULL DEFAULT 0;

ALTER TABLE orders ADD COLUMN delivery_model TEXT NOT NULL DEFAULT 'hosted_saas' CHECK (delivery_model IN ('hosted_saas', 'self_hosted', 'hybrid'));
ALTER TABLE orders ADD COLUMN organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'provisioning', 'delivered', 'provisioning_failed'));

ALTER TABLE subscriptions ADD COLUMN delivery_model TEXT NOT NULL DEFAULT 'hosted_saas' CHECK (delivery_model IN ('hosted_saas', 'self_hosted', 'hybrid'));
ALTER TABLE subscriptions ADD COLUMN organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL;

ALTER TABLE plans ADD COLUMN allowed_delivery_models_json TEXT NOT NULL DEFAULT '["hosted_saas"]';
ALTER TABLE plans ADD COLUMN dlp_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE plans ADD COLUMN integrations_enabled INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_org_members_user ON organization_members(user_id);
CREATE INDEX IF NOT EXISTS idx_team_invites_org ON team_invitations(organization_id);
