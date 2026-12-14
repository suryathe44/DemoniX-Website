"use strict";

function getSheetsConfig() {
  return {
    webhookUrl: (process.env.GOOGLE_SHEETS_WEBHOOK_URL || "").trim(),
    secret: (process.env.GOOGLE_SHEETS_WEBHOOK_SECRET || "").trim()
  };
}

async function syncToGoogleSheets(eventType, data = {}, fetchImpl = globalThis.fetch) {
  const cfg = getSheetsConfig();
  if (!cfg.webhookUrl || typeof fetchImpl !== "function") {
    return { skipped: true, reason: "GOOGLE_SHEETS_WEBHOOK_URL not configured" };
  }

  // Strip any sensitive fields if accidentally passed
  const safeData = { ...data };
  delete safeData.password;
  delete safeData.password_hash;
  delete safeData.rawSecret;
  delete safeData.privateKey;

  const payload = {
    eventType,
    secret: cfg.secret,
    timestamp: new Date().toISOString(),
    portalUrl: `${process.env.APP_BASE_URL || "https://demonix.site"}/portal`,
    data: safeData
  };

  try {
    const res = await fetchImpl(cfg.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: String(err.message || "Google Sheets sync failed") };
  }
}

module.exports = { syncToGoogleSheets, getSheetsConfig };
