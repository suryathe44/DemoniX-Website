-- 007_provisioning_licensing_hybrid.sql: Provisioning Jobs, Ed25519 Licenses, Releases, Downloads & Hybrid Deployments

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  delivery_model TEXT NOT NULL CHECK (delivery_model IN ('hosted_saas', 'self_hosted')),
  environment TEXT NOT NULL DEFAULT 'production',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('provisioning', 'active', 'degraded', 'suspended', 'revoked')),
  version TEXT NOT NULL DEFAULT 'v2.1.1',
  base_url TEXT NOT NULL DEFAULT '',
  data_routing_mode TEXT NOT NULL DEFAULT 'local_only' CHECK (data_routing_mode IN ('local_only', 'explicit_sync')),
  allow_cloud_routing INTEGER NOT NULL DEFAULT 0,
  last_heartbeat_at TEXT,
  health_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE api_keys ADD COLUMN deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL;
ALTER TABLE api_keys ADD COLUMN organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS licenses (
  id TEXT PRIMARY KEY,
  license_key_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
  delivery_model TEXT NOT NULL CHECK (delivery_model IN ('hosted_saas', 'self_hosted', 'hybrid')),
  product_edition TEXT NOT NULL,
  permitted_features_json TEXT NOT NULL DEFAULT '[]',
  usage_limits_json TEXT NOT NULL DEFAULT '{}',
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  grace_until TEXT,
  licence_version TEXT NOT NULL DEFAULT '1.0',
  payload_json TEXT NOT NULL,
  signature_b64 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'grace_period', 'expired', 'revoked')),
  revocation_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS license_history (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  actor_user_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL DEFAULT 'stable' CHECK (channel IN ('stable', 'lts', 'security')),
  release_notes TEXT NOT NULL,
  migration_notes TEXT NOT NULL DEFAULT '',
  docker_image TEXT NOT NULL DEFAULT 'ghcr.io/suryathe44/archoncorex:v2.1.1',
  is_published INTEGER NOT NULL DEFAULT 1,
  published_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS download_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  license_id TEXT REFERENCES licenses(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provisioning_jobs (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  delivery_model TEXT NOT NULL CHECK (delivery_model IN ('hosted_saas', 'self_hosted', 'hybrid')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  steps_json TEXT NOT NULL DEFAULT '[]',
  last_error TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deployments_org ON deployments(organization_id);
CREATE INDEX IF NOT EXISTS idx_licenses_org ON licenses(organization_id);
CREATE INDEX IF NOT EXISTS idx_provisioning_status ON provisioning_jobs(status);
