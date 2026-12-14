"use strict";

const { generateId, nowIso } = require("./security");
const { recordAudit } = require("./db");
const { ensureUserOrganization } = require("./orgs");
const { createDeployment } = require("./deployments");
const { createApiKey } = require("./keys");
const { issueSignedLicense } = require("./licensing");
const { createShortLivedDownloadToken } = require("./packages");
const { sendTransactionalEmail } = require("./notifications");
const { syncToGoogleSheets } = require("./sheetsSync");

function runPurchaseToDeliveryProvisioning(db, orderId, ipAddress = "") {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
  if (!order) return { error: "Order not found.", status: 404 };
  if (order.status !== "paid") {
    return { error: "Cannot provision an unpaid order.", status: 400 };
  }

  // Idempotent return if already completed
  const existingJob = db.prepare("SELECT * FROM provisioning_jobs WHERE order_id = ?").get(order.id);
  if (existingJob && existingJob.status === "completed" && order.delivery_status === "delivered") {
    return { status: 200, provisioned: true, idempotent: true, job: existingJob };
  }

  const ts = nowIso();
  const jobId = existingJob ? existingJob.id : generateId("prv");
  const steps = [];

  if (!existingJob) {
    db.prepare(`
      INSERT INTO provisioning_jobs (id, order_id, user_id, delivery_model, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'running', 1, ?, ?)
    `).run(jobId, order.id, order.user_id, order.delivery_model || "hosted_saas", ts, ts);
  } else {
    db.prepare(`
      UPDATE provisioning_jobs SET status = 'running', attempts = attempts + 1, last_error = '', updated_at = ? WHERE id = ?
    `).run(ts, jobId);
  }

  db.prepare("UPDATE orders SET delivery_status = 'provisioning', updated_at = ? WHERE id = ?").run(ts, order.id);

  try {
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(order.user_id);
    const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(order.plan_id);
    const tx = db.prepare("SELECT * FROM transactions WHERE order_id = ? ORDER BY created_at DESC LIMIT 1").get(order.id);
    const sub = tx ? db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(tx.subscription_id) : null;
    if (!user || !plan || !sub) {
      throw new Error("Missing user, plan, or subscription for provisioning.");
    }
    steps.push("verified_payment_and_plan");

    // 1. Ensure Organization exists & link to order/subscription
    const org = order.organization_id
      ? db.prepare("SELECT * FROM organizations WHERE id = ?").get(order.organization_id)
      : ensureUserOrganization(db, user);
    db.prepare("UPDATE orders SET organization_id = ? WHERE id = ?").run(org.id, order.id);
    db.prepare("UPDATE subscriptions SET organization_id = ? WHERE id = ?").run(org.id, sub.id);
    db.prepare("UPDATE provisioning_jobs SET organization_id = ?, subscription_id = ? WHERE id = ?").run(org.id, sub.id, jobId);
    steps.push("organization_activated");

    const deliveryModel = order.delivery_model || sub.delivery_model || "hosted_saas";
    const createdDeployments = [];
    const createdKeys = [];

    // 2. Provision Hosted SaaS deployment if hosted_saas or hybrid
    if (deliveryModel === "hosted_saas" || deliveryModel === "hybrid") {
      let hostedDep = db.prepare(`
        SELECT * FROM deployments WHERE organization_id = ? AND delivery_model = 'hosted_saas' LIMIT 1
      `).get(org.id);
      if (!hostedDep) {
        hostedDep = createDeployment(db, {
          organizationId: org.id,
          userId: user.id,
          subscriptionId: sub.id,
          name: `${org.name} Hosted Cloud`,
          deliveryModel: "hosted_saas",
          environment: "production",
          baseUrl: process.env.ARCHON_API_BASE_URL || "https://archoncorex.demonix.site"
        });
      }
      createdDeployments.push(hostedDep);

      // Issue initial deployment-scoped agent key if none exists for this deployment
      const existingDepKey = db.prepare("SELECT id FROM api_keys WHERE deployment_id = ? AND status = 'active'").get(hostedDep.id);
      if (!existingDepKey) {
        const keyRes = createApiKey(db, user, { name: `${hostedDep.name} Agent Key`, role: "agent" }, ipAddress);
        if (keyRes.apiKey) {
          db.prepare("UPDATE api_keys SET deployment_id = ?, organization_id = ? WHERE id = ?")
            .run(hostedDep.id, org.id, keyRes.apiKey.id);
          createdKeys.push({ id: keyRes.apiKey.id, prefix: keyRes.apiKey.key_prefix, deploymentId: hostedDep.id });
        }
      }
      steps.push("hosted_saas_provisioned");
    }

    // 3. Provision Self-Hosted deployment, Ed25519 Licence & Package Token if self_hosted or hybrid
    let issuedLicense = null;
    let downloadLink = null;
    if (deliveryModel === "self_hosted" || deliveryModel === "hybrid") {
      let selfDep = db.prepare(`
        SELECT * FROM deployments WHERE organization_id = ? AND delivery_model = 'self_hosted' LIMIT 1
      `).get(org.id);
      if (!selfDep) {
        selfDep = createDeployment(db, {
          organizationId: org.id,
          userId: user.id,
          subscriptionId: sub.id,
          name: `${org.name} Self-Hosted Enterprise`,
          deliveryModel: "self_hosted",
          environment: "on-prem",
          dataRoutingMode: "local_only",
          allowCloudRouting: false
        });
      }
      createdDeployments.push(selfDep);

      const existingDepKey = db.prepare("SELECT id FROM api_keys WHERE deployment_id = ? AND status = 'active'").get(selfDep.id);
      if (!existingDepKey) {
        const keyRes = createApiKey(db, user, { name: `${selfDep.name} Key`, role: "agent" }, ipAddress);
        if (keyRes.apiKey) {
          db.prepare("UPDATE api_keys SET deployment_id = ?, organization_id = ? WHERE id = ?")
            .run(selfDep.id, org.id, keyRes.apiKey.id);
          createdKeys.push({ id: keyRes.apiKey.id, prefix: keyRes.apiKey.key_prefix, deploymentId: selfDep.id });
        }
      }

      issuedLicense = db.prepare("SELECT * FROM licenses WHERE subscription_id = ? AND status = 'active' LIMIT 1").get(sub.id);
      if (!issuedLicense) {
        issuedLicense = issueSignedLicense(db, {
          userId: user.id,
          organizationId: org.id,
          subscription: sub,
          plan,
          deploymentId: selfDep.id,
          deliveryModel
        });
      }

      const latestRel = db.prepare("SELECT * FROM releases WHERE is_published = 1 ORDER BY published_at DESC LIMIT 1").get();
      if (latestRel) {
        downloadLink = createShortLivedDownloadToken(db, {
          userId: user.id,
          organizationId: org.id,
          releaseId: latestRel.id,
          licenseId: issuedLicense.id,
          ttlMinutes: 60
        });
      }
      steps.push("self_hosted_license_and_package_provisioned");
    }

    // 4. Mark provisioning complete & delivered
    const doneTs = nowIso();
    db.prepare(`
      UPDATE provisioning_jobs SET status = 'completed', steps_json = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify(steps), doneTs, jobId);

    db.prepare("UPDATE orders SET delivery_status = 'delivered', updated_at = ? WHERE id = ?").run(doneTs, order.id);

    // 5. Dispatch transactional emails (no confidential keys/secrets attached!)
    sendTransactionalEmail(db, {
      userId: user.id,
      toEmail: user.email,
      templateKey: "welcome_provisioned",
      context: { organizationName: org.name, planName: plan.name, deliveryModel }
    });

    if (issuedLicense) {
      sendTransactionalEmail(db, {
        userId: user.id,
        toEmail: user.email,
        templateKey: "license_available",
        context: {
          licenseKeyId: issuedLicense.license_key_id,
          deliveryModel,
          dashboardUrl: `${process.env.APP_BASE_URL || "http://127.0.0.1:5175"}/portal`
        }
      });
    }

    syncToGoogleSheets("delivery_provisioned", {
      orderId: order.id,
      email: user.email,
      organizationName: org.name,
      deliveryModel,
      licenseKeyId: issuedLicense ? issuedLicense.license_key_id : "",
      deploymentCount: createdDeployments.length
    }).catch(() => {});

    recordAudit(db, {
      actorUserId: user.id,
      actorEmail: user.email,
      action: "provisioning.completed",
      targetType: "order",
      targetId: order.id,
      metadata: { jobId, organizationId: org.id, deliveryModel, steps },
      ipAddress
    });

    return {
      status: 200,
      provisioned: true,
      job: db.prepare("SELECT * FROM provisioning_jobs WHERE id = ?").get(jobId),
      organization: org,
      deployments: createdDeployments,
      license: issuedLicense,
      downloadToken: downloadLink ? downloadLink.token : null
    };
  } catch (err) {
    const failTs = nowIso();
    const errMsg = String(err.message || "Provisioning error").slice(0, 400);
    db.prepare(`
      UPDATE provisioning_jobs SET status = 'failed', steps_json = ?, last_error = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify(steps), errMsg, failTs, jobId);
    db.prepare("UPDATE orders SET delivery_status = 'provisioning_failed', updated_at = ? WHERE id = ?").run(failTs, order.id);

    recordAudit(db, {
      actorUserId: order.user_id,
      action: "provisioning.failed",
      targetType: "order",
      targetId: order.id,
      metadata: { jobId, error: errMsg, steps },
      ipAddress
    });

    return { status: 500, provisioned: false, error: errMsg, jobId };
  }
}

module.exports = { runPurchaseToDeliveryProvisioning };
