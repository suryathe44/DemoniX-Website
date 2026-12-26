"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("Developer 7-day no-card trial: activates trialing entitlement once and blocks duplicate trials", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "demonix-trial-"));
  const dbPath = path.join(tmpDir, "test.sqlite");
  const app = createApp({ dbPath });

  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const { port } = app.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const unauth = await fetch(`${baseUrl}/api/billing/start-trial`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(unauth.status, 401);

    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Trial Builder",
        email: "trial-builder@example.com",
        password: "StrongPassword123!"
      })
    });
    assert.equal(reg.status, 201);
    const cookie = extractCookie(reg);
    assert.ok(cookie);

    // Before activating trial, portal package download MUST be blocked (403)
    const preDl = await fetch(`${baseUrl}/api/downloads/request-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: "{}"
    });
    assert.equal(preDl.status, 403);

    const first = await fetch(`${baseUrl}/api/billing/start-trial`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie
      },
      body: "{}"
    });
    assert.equal(first.status, 201);
    const firstJson = await first.json();
    assert.equal(firstJson.subscription.status, "trialing");
    assert.ok(String(firstJson.subscription.gateway_subscription_id).startsWith("trial_"));
    assert.ok(firstJson.trialEndsAt);

    const dash = await fetch(`${baseUrl}/api/portal/dashboard`, {
      headers: { Cookie: cookie }
    });
    assert.equal(dash.status, 200);
    const dashJson = await dash.json();
    assert.equal(dashJson.entitlement.status, "trialing");
    assert.ok(dashJson.licenses.length >= 1);
    assert.equal(dashJson.licenses[0].expires_at, dashJson.licenses[0].grace_until);

    // After activating trial, portal package download succeeds and returns a zip
    const dlTok = await fetch(`${baseUrl}/api/downloads/request-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: "{}"
    });
    assert.equal(dlTok.status, 201);
    const dlTokJson = await dlTok.json();
    assert.ok(dlTokJson.downloadUrl);

    const pkgRes = await fetch(`${baseUrl}${dlTokJson.downloadUrl}`, {
      headers: { Cookie: cookie }
    });
    assert.equal(pkgRes.status, 200);
    assert.match(pkgRes.headers.get("content-type") || "", /zip/i);
    const pkgBytes = new Uint8Array(await pkgRes.arrayBuffer());
    assert.equal(pkgBytes[0], 0x50); // 'P'
    assert.equal(pkgBytes[1], 0x4b); // 'K'

    const second = await fetch(`${baseUrl}/api/billing/start-trial`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie
      },
      body: "{}"
    });
    assert.equal(second.status, 409);
  } finally {
    app.close();
    app.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
