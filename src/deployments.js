"use strict";

const { cleanString, generateId, nowIso } = require("./security");
const { recordAudit } = require("./db");
const { getOrgMembership } = require("./orgs");

function createDeployment(db, {
  organizationId,
  userId,
  subscriptionId = null,
  name,
  deliveryModel,
  environment = "production",
  baseUrl = "",
  dataRoutingMode = "local_only",
  allowCloudRouting = false
}) {
  const id = generateId("dep");
  const ts = nowIso();
  const safeRouting = dataRoutingMode === "explicit_sync" && allowCloudRouting ? "explicit_sync" : "local_only";
  const cloudFlag = safeRouting === "explicit_sync" && allowCloudRouting ? 1 : 0;

  db.prepare(`
    INSERT INTO deployments (
      id, organization_id, user_id, subscription_id, name, delivery_model,
      environment, status, version, base_url, data_routing_mode, allow_cloud_routing,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'v2.1.1', ?, ?, ?, ?, ?)
  `).run(
    id, organizationId, userId, subscriptionId,
    cleanString(name, 100) || `${deliveryModel}-workspace`,
    deliveryModel === "self_hosted" ? "self_hosted" : "hosted_saas",
    cleanString(environment, 40) || "production",
    cleanString(baseUrl, 250),
    safeRouting,
    cloudFlag,
    ts,
    ts
  );

  return db.prepare("SELECT * FROM deployments WHERE id = ?").get(id);
}

function registerHybridDeployment(db, user, { organizationId, name, deliveryModel, environment, baseUrl }, ipAddress = "") {
  const member = getOrgMembership(db, organizationId, user.id);
  if (!member || !["Owner", "Administrator", "Developer"].includes(member.role)) {
    return { error: "Insufficient permissions to register a deployment.", status: 403 };
  }

  const ent = db.prepare("SELECT * FROM entitlements WHERE user_id = ? OR organization_id = ?").get(user.id, organizationId);
  const sub = db.prepare("SELECT * FROM subscriptions WHERE organization_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
    .get(organizationId) || db.prepare("SELECT * FROM subscriptions WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1").get(user.id);

  if (!sub && !ent) {
    return { error: "An active subscription is required to register deployments.", status: 403 };
  }
  if (deliveryModel === "self_hosted" && sub && !["self_hosted", "hybrid"].includes(sub.delivery_model)) {
    return { error: "Your current subscription delivery model is hosted_saas only. Upgrade or switch to hybrid/self_hosted.", status: 403 };
  }

  const dep = createDeployment(db, {
    organizationId,
    userId: user.id,
    subscriptionId: sub ? sub.id : null,
    name,
    deliveryModel,
    environment,
    baseUrl,
    dataRoutingMode: "local_only",
    allowCloudRouting: false
  });

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "deployment.registered",
    targetType: "deployment",
    targetId: dep.id,
    metadata: { organizationId, deliveryModel, environment },
    ipAddress
  });

  return { status: 201, deployment: dep };
}

function updateDeploymentRouting(db, user, deploymentId, { dataRoutingMode, allowCloudRouting }, ipAddress = "") {
  const dep = db.prepare("SELECT * FROM deployments WHERE id = ?").get(deploymentId);
  if (!dep) return { error: "Deployment not found.", status: 404 };

  const member = getOrgMembership(db, dep.organization_id, user.id);
  if (!member || !["Owner", "Administrator"].includes(member.role)) {
    return { error: "Only Owners or Administrators can change explicit data routing.", status: 403 };
  }

  const explicitSync = dataRoutingMode === "explicit_sync" && Boolean(allowCloudRouting);
  const nextMode = explicitSync ? "explicit_sync" : "local_only";
  const nextFlag = explicitSync ? 1 : 0;

  db.prepare("UPDATE deployments SET data_routing_mode = ?, allow_cloud_routing = ?, updated_at = ? WHERE id = ?")
    .run(nextMode, nextFlag, nowIso(), dep.id);

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "deployment.routing_updated",
    targetType: "deployment",
    targetId: dep.id,
    metadata: { data_routing_mode: nextMode, allow_cloud_routing: nextFlag },
    ipAddress
  });

  return { status: 200, deployment: db.prepare("SELECT * FROM deployments WHERE id = ?").get(dep.id) };
}

function recordDeploymentHeartbeat(db, deploymentId, { version, health = {} }) {
  const dep = db.prepare("SELECT * FROM deployments WHERE id = ?").get(deploymentId);
  if (!dep) return { error: "Deployment not found.", status: 404 };
  const ts = nowIso();
  db.prepare(`
    UPDATE deployments
    SET version = COALESCE(NULLIF(?, ''), version),
        health_json = ?,
        last_heartbeat_at = ?,
        status = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    cleanString(version, 32),
    JSON.stringify(health || {}),
    ts,
    health.degraded ? "degraded" : "active",
    ts,
    dep.id
  );
  return { status: 200, deployment: db.prepare("SELECT * FROM deployments WHERE id = ?").get(dep.id) };
}

module.exports = {
  createDeployment,
  registerHybridDeployment,
  updateDeploymentRouting,
  recordDeploymentHeartbeat
};
