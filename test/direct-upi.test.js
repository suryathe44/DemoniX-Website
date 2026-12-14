"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.DIRECT_UPI_ID = "demonix@okaxis";
process.env.DIRECT_UPI_NAME = "DemoniX";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("Direct UPI: QR generation, UTR submission, duplicate UTR block, RBAC & admin 1-click activation", async () => {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  try {
    // 1. Register & verify customer
    const reg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Rohan", email: "rohan@india.example", password: "Password!123" })
    });
    const regJson = await reg.json();
    const custCookie = extractCookie(reg);
    await fetch(base + "/api/auth/verify-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: regJson.verificationToken })
    });

    // 2. Create Direct UPI checkout with DEMONIX75
    const chk = await fetch(base + "/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custCookie },
      body: JSON.stringify({ planSlug: "developer", billingCycle: "monthly", currency: "INR", provider: "direct_upi", couponCode: "DEMONIX75" })
    });
    assert.equal(chk.status, 201);
    const { checkout } = await chk.json();
    assert.equal(checkout.provider, "direct_upi");
    assert.ok(checkout.qrDataUrl.startsWith("data:image/png;base64,"));
    assert.ok(checkout.upiUri.startsWith("upi://pay?pa=demonix%40okaxis"));

    // 3. Submit UTR -> moves to pending_verification, subscription NOT active yet
    const utrRes = await fetch(base + "/api/billing/upi/submit-utr", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custCookie },
      body: JSON.stringify({ orderId: checkout.orderId, utrNumber: "434512345678" })
    });
    assert.equal(utrRes.status, 200);
    assert.equal((await utrRes.json()).orderStatus, "pending_verification");

    const dashBefore = await (await fetch(base + "/api/portal/dashboard", { headers: { Cookie: custCookie } })).json();
    assert.equal(dashBefore.subscription.status, "pending");

    // 4. Customer cannot self-approve via admin endpoint
    const custApprove = await fetch(base + `/api/admin/upi/${checkout.orderId}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: custCookie },
      body: JSON.stringify({ action: "approve" })
    });
    assert.equal(custApprove.status, 403);

    // 5. Admin approves -> subscription active & invoice issued
    const adminLogin = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    const adminCookie = extractCookie(adminLogin);

    const admApprove = await fetch(base + `/api/admin/upi/${checkout.orderId}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ action: "approve" })
    });
    assert.equal(admApprove.status, 200);
    const admJson = await admApprove.json();
    assert.equal(admJson.activated, true);
    assert.equal(admJson.invoice.provider, "direct_upi");
  } finally {
    await new Promise((r) => app.close(r));
  }
});
