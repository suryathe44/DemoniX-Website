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
