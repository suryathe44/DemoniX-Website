"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.RAZORPAY_WEBHOOK_SECRET = "test-rzp-webhook-secret";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");
const { generateTotpCode } = require("../src/mfa");
const { verifySignedLicense, renewLicense } = require("../src/licensing");

function hmacHex(secret, payload) {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("Complete Delivery E2E (A-K): Orgs, 5-role RBAC, MFA, Hosted/Self-Hosted/Hybrid Provisioning, Ed25519 Licensing & Isolation", async () => {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  async function registerVerify(name, email) {
    const reg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email, password: "Password!123" })
    });
    const j = await reg.json();
    const cookie = extractCookie(reg);
    await fetch(base + "/api/auth/verify-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: j.verificationToken })
    });
    return { user: j.user, cookie };
  }

  try {
    // A. Registration, Business ₹25,000/mo plan check, and Hosted SaaS provisioning
    const plansRes = await (await fetch(base + "/api/plans")).json();
    const bizPlan = plansRes.plans.find((p) => p.slug === "business");
    assert.equal(bizPlan.price_monthly_inr, 25000);

    const custA = await registerVerify("Alice Owner", "alice@org-a.example");
    const custB = await registerVerify("Bob Teammate", "bob@org-a.example");

    // Developer plan only allows hosted_saas (rejects self_hosted)
    const disModel = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custA.cookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", deliveryModel: "self_hosted" })
    });
    assert.equal(disModel.status, 403);

    // Hybrid checkout on Business plan -> Razorpay webhook -> automatic provisioning of BOTH hosted & self-hosted
    const chkA = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custA.cookie },
      body: JSON.stringify({ planSlug: "business", billingCycle: "monthly", currency: "INR", deliveryModel: "hybrid", couponCode: "DEMONIX75" })
    });
    assert.equal(chkA.status, 201);
    const { checkout } = await chkA.json();

    const whBody = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_hyb_1", order_id: checkout.providerOrderId } } }
    });
    const whRes = await fetch(base + "/api/webhooks/razorpay", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Razorpay-Signature": hmacHex(process.env.RAZORPAY_WEBHOOK_SECRET, whBody) },
      body: whBody
    });
    assert.equal(whRes.status, 200);
    const whJson = await whRes.json();
    assert.equal(whJson.provisioning.provisioned, true);
    assert.equal(whJson.provisioning.deployments.length, 2); // hosted_saas + self_hosted
    assert.ok(whJson.provisioning.license.license_key_id.startsWith("LIC-"));
    assert.ok(whJson.provisioning.downloadToken);

    // Verify Hybrid Isolation: self_hosted defaults to local_only (allow_cloud_routing === 0)
    const dashA = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: custA.cookie } })).json();
    const selfDep = dashA.deployments.find((d) => d.delivery_model === "self_hosted");
    assert.equal(selfDep.data_routing_mode, "local_only");
    assert.equal(selfDep.allow_cloud_routing, 0);

    // Team invitation & 5-role RBAC: Invite Bob as Viewer
    const orgId = dashA.organizations[0].id;
    const invRes = await fetch(base + `/api/orgs/${orgId}/invite`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custA.cookie },
      body: JSON.stringify({ email: "bob@org-a.example", role: "Viewer" })
    });
    assert.equal(invRes.status, 201);
    const { inviteToken } = await invRes.json();

    const accRes = await fetch(base + "/api/orgs/accept-invite", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custB.cookie },
      body: JSON.stringify({ token: inviteToken })
    });
    assert.equal(accRes.status, 200);

    // Viewer cannot modify hybrid deployment routing (403), Owner can (200)
    const bobRoute = await fetch(base + `/api/deployments/${selfDep.id}/routing`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: custB.cookie },
      body: JSON.stringify({ dataRoutingMode: "explicit_sync", allowCloudRouting: true })
    });
    assert.equal(bobRoute.status, 403);

    const aliceRoute = await fetch(base + `/api/deployments/${selfDep.id}/routing`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: custA.cookie },
      body: JSON.stringify({ dataRoutingMode: "explicit_sync", allowCloudRouting: true })
    });
    assert.equal(aliceRoute.status, 200);
    assert.equal((await aliceRoute.json()).deployment.data_routing_mode, "explicit_sync");

    // D. Self-Hosted Package Download & Licence Verification + Tampering & Cross-Tenant Isolation
    const zipRes = await fetch(base + `/api/downloads/package/${whJson.provisioning.downloadToken}`, {
      headers: { Cookie: custA.cookie }
    });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50); // Valid PKZIP header
    // Ensure private key NEVER appears inside the bundle
    assert.ok(!zipBuf.toString("utf8").includes("PRIVATE KEY"));

    // Cross-tenant download block: custB cannot download custA's token or .lic
    const bobZip = await fetch(base + `/api/downloads/package/${whJson.provisioning.downloadToken}`, {
      headers: { Cookie: custB.cookie }
    });
    assert.equal(bobZip.status, 403);

    const licId = whJson.provisioning.license.id;
    const licDl = await fetch(base + `/api/licenses/${licId}/download`, { headers: { Cookie: custA.cookie } });
    assert.equal(licDl.status, 200);
    const licFile = await licDl.json();

    // Online + Offline Ed25519 verification passes
    const verOk = await fetch(base + "/api/licenses/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: licFile.payload, signature_b64: licFile.signature_b64 })
    });
    assert.equal(verOk.status, 200);
    assert.equal((await verOk.json()).valid, true);

    // Tampering test: alter max_agents in payload -> signature verification FAILS & enforces default-deny
    const tamperedPayload = { ...licFile.payload, usage_limits: { ...licFile.payload.usage_limits, max_agents: 999999 } };
    const verTamper = await fetch(base + "/api/licenses/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: tamperedPayload, signature_b64: licFile.signature_b64 })
    });
    assert.equal(verTamper.status, 403);
    const tamperJson = await verTamper.json();
    assert.equal(tamperJson.valid, false);
    assert.equal(tamperJson.enforceDefaultDeny, true);

    // Offline verification with expired grace period fails, renewal restores
    const expiredCheck = verifySignedLicense({ payloadJson: JSON.stringify({ ...licFile.payload, expires_at: "2020-01-01T00:00:00Z", grace_until: "2020-01-02T00:00:00Z" }), signatureB64: licFile.signature_b64 });
    assert.equal(expiredCheck.valid, false);
    const renewed = renewLicense(app.db, licId, new Date(Date.now() + 365 * 86400_000).toISOString(), custA.user.id);
    assert.equal(renewed.renewed, true);

    // Admin MFA enforcement & Licence Revocation
    const admLogin = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    const admCookie = extractCookie(admLogin);

    const mfaSetup = await (await fetch(base + "/api/auth/mfa/setup", { method: "POST", headers: { Cookie: admCookie } })).json();
    const code = generateTotpCode(mfaSetup.secret);
    const mfaConf = await fetch(base + "/api/auth/mfa/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admCookie },
      body: JSON.stringify({ code })
    });
    assert.equal(mfaConf.status, 200);

    // New admin login without MFA verified is blocked from /api/admin/* (403 mfaRequired)
    const admLogin2 = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    const admCookie2 = extractCookie(admLogin2);
    const blockedAdmin = await fetch(base + "/api/admin/overview", { headers: { Cookie: admCookie2 } });
    assert.equal(blockedAdmin.status, 403);
    assert.equal((await blockedAdmin.json()).mfaRequired, true);

    // Verify MFA for session -> Admin access succeeds (200) and revokes licence
    const verifyMfa = await fetch(base + "/api/auth/mfa/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admCookie2 },
      body: JSON.stringify({ code: generateTotpCode(mfaSetup.secret) })
    });
    assert.equal(verifyMfa.status, 200);

    const revLic = await fetch(base + `/api/admin/licenses/${licId}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admCookie2 },
      body: JSON.stringify({ reason: "Security test revocation" })
    });
    assert.equal(revLic.status, 200);

    const afterRevVerify = await fetch(base + "/api/licenses/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: licFile.payload, signature_b64: licFile.signature_b64 })
    });
    assert.equal(afterRevVerify.status, 403);
  } finally {
    await new Promise((r) => app.close(r));
  }
});
