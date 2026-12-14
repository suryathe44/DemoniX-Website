"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.GOOGLE_CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";

const { createApp } = require("../server");

function extractCookie(res) {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

test("Google Sign-In: ID-token verification, registration, returning login, safe account linking & CSP", async () => {
  const mockVerifier = async (token) => {
    if (token === "tok_new_user") {
      return {
        sub: "google_sub_101",
        email: "new.google@example.com",
        email_verified: true,
        name: "Google Founder",
        picture: "https://lh3.googleusercontent.com/a/avatar"
      };
    }
    if (token === "tok_unverified") {
      return {
        sub: "google_sub_999",
        email: "unverified@example.com",
        email_verified: false,
        name: "Unverified"
      };
    }
    if (token === "tok_existing_email") {
      return {
        sub: "google_sub_202",
        email: "existing.local@example.com",
        email_verified: true,
        name: "Existing Local"
      };
    }
    throw new Error("Invalid ID token");
  };

  const app = createApp({ dbPath: ":memory:", verifyGoogleToken: mockVerifier });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;

  try {
    // 1. Config endpoint exposes clientId only (never client_secret)
    const cfg = await (await fetch(base + "/api/auth/google/config")).json();
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.clientId, process.env.GOOGLE_CLIENT_ID);

    // 2. /portal CSP allows https://accounts.google.com without unsafe-eval
    const portalRes = await fetch(base + "/portal");
    assert.equal(portalRes.status, 200);
    const csp = portalRes.headers.get("content-security-policy");
    assert.ok(csp.includes("https://accounts.google.com"));
    assert.ok(!csp.includes("unsafe-eval"));

    // 3. Reject invalid & unverified tokens
    const badRes = await fetch(base + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: "forged_token" })
    });
    assert.equal(badRes.status, 401);

    const unvRes = await fetch(base + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: "tok_unverified" })
    });
    assert.equal(unvRes.status, 403);

    // 4. New Google user registration + dashboard access
    const gReg = await fetch(base + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: "tok_new_user" })
    });
    assert.equal(gReg.status, 200);
    const gRegJson = await gReg.json();
    assert.equal(gRegJson.user.role, "customer");
    assert.equal(gRegJson.user.email_verified, true);
    assert.equal(gRegJson.linked, false);
    const cookie = extractCookie(gReg);
    assert.ok(cookie.includes("demonix_session="));

    const dash = await fetch(base + "/api/portal/dashboard", { headers: { Cookie: cookie } });
    assert.equal(dash.status, 200);

    // 5. Returning login reuses same user
    const gRet = await fetch(base + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: "tok_new_user" })
    });
    assert.equal(gRet.status, 200);
    assert.equal((await gRet.json()).user.id, gRegJson.user.id);

    // 6. Safe account linking for existing email/password account
    const localReg = await fetch(base + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Existing Local", email: "existing.local@example.com", password: "Password!123" })
    });
    assert.equal(localReg.status, 201);
    const localId = (await localReg.json()).user.id;

    const linkRes = await fetch(base + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: "tok_existing_email" })
    });
    assert.equal(linkRes.status, 200);
    const linkJson = await linkRes.json();
    assert.equal(linkJson.linked, true);
    assert.equal(linkJson.user.id, localId);
    assert.equal(linkJson.user.email_verified, true);
  } finally {
    await new Promise((r) => app.close(r));
  }
});
