"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { syncToGoogleSheets } = require("../src/sheetsSync");

test("Google Sheets Sync: sends structured events with secret, strips sensitive fields, and handles errors safely", async () => {
  delete process.env.GOOGLE_SHEETS_WEBHOOK_URL;
  const skipped = await syncToGoogleSheets("customer_registered", { email: "a@b.com" });
  assert.equal(skipped.skipped, true);

  process.env.GOOGLE_SHEETS_WEBHOOK_URL = "https://script.google.com/macros/s/test/exec";
  process.env.GOOGLE_SHEETS_WEBHOOK_SECRET = "gs_secret_123";

  let capturedPayload = null;
  const mockFetch = async (_url, opts) => {
    capturedPayload = JSON.parse(opts.body);
    return { ok: true, status: 200 };
  };

  const res = await syncToGoogleSheets(
    "payment_receipt_invoice",
    {
      invoiceNumber: "DX-2026-0001",
      email: "buyer@example.com",
      password_hash: "should_be_stripped",
      rawSecret: "arch_agt_secret_should_be_stripped",
      privateKey: "PRIVATE_KEY_STRIPPED"
    },
    mockFetch
  );

  assert.equal(res.ok, true);
  assert.equal(capturedPayload.secret, "gs_secret_123");
  assert.equal(capturedPayload.eventType, "payment_receipt_invoice");
  assert.equal(capturedPayload.data.invoiceNumber, "DX-2026-0001");
  assert.equal(capturedPayload.data.password_hash, undefined);
  assert.equal(capturedPayload.data.rawSecret, undefined);
  assert.equal(capturedPayload.data.privateKey, undefined);

  const failRes = await syncToGoogleSheets("customer_registered", { email: "x@y.com" }, async () => {
    throw new Error("Network timeout");
  });
  assert.equal(failRes.ok, false);
});
