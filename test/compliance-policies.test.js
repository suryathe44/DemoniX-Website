"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.SESSION_SECRET = "test-session-secret-32-chars-minimum";
process.env.ADMIN_EMAIL = "admin@demonix.site";
process.env.ADMIN_PASSWORD = "AdminStrongPassword!2026";

const { createApp } = require("../server");

test("Compliance Policy Pages: public access without login, canonical URLs, footer links & checkout consent", async () => {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.address().port}`;

  try {
    const pages = [
      { path: "/acceptable-use", canonical: "https://demonix.site/acceptable-use", mustContain: ["Non-Consensual Intimate Imagery", "Deceptive Deepfakes", "demonix.site@gmail.com"] },
      { path: "/terms", canonical: "https://demonix.site/terms", mustContain: ["Terms of Service", "ArchonCoreX", "Limitation of Liability", "demonix.site@gmail.com"] },
      { path: "/privacy", canonical: "https://demonix.site/privacy", mustContain: ["Privacy Policy", "Payment Processors", "demonix.site@gmail.com"] },
      { path: "/refund-policy", canonical: "https://demonix.site/refund-policy", mustContain: ["Refund &amp; Cancellation Policy", "Statutory Consumer Rights", "demonix.site@gmail.com"] }
    ];

    for (const p of pages) {
      const res = await fetch(base + p.path);
      assert.equal(res.status, 200, `${p.path} should return 200 for logged-out visitor`);
      const html = await res.text();
      assert.ok(html.includes(`<link rel="canonical" href="${p.canonical}">`), `${p.path} missing canonical tag`);
      for (const needle of p.mustContain) {
        assert.ok(html.includes(needle), `${p.path} missing expected content: ${needle}`);
      }
      for (const link of ["/terms", "/privacy", "/refund-policy", "/acceptable-use"]) {
        assert.ok(html.includes(`href="${link}"`), `${p.path} footer missing ${link}`);
      }
    }

    // Check / and /pricing footer links + unchecked checkout consent checkbox
    const homeHtml = await (await fetch(base + "/")).text();
    for (const link of ["/terms", "/privacy", "/refund-policy", "/acceptable-use"]) {
      assert.ok(homeHtml.includes(`href="${link}"`), `Home footer missing ${link}`);
    }

    const pricingRes = await fetch(base + "/pricing");
    assert.equal(pricingRes.status, 200);
    const pricingHtml = await pricingRes.text();
    assert.ok(pricingHtml.includes('id="checkout-consent"'), "/pricing missing checkout consent checkbox");
    assert.ok(!pricingHtml.includes('id="checkout-consent" type="checkbox" checked'), "Checkout consent must be unchecked by default");
    for (const link of ["/terms", "/privacy", "/refund-policy", "/acceptable-use"]) {
      assert.ok(pricingHtml.includes(`href="${link}"`), `/pricing missing policy link ${link}`);
    }
  } finally {
    app.close();
  }
});
