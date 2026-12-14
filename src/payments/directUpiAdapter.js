"use strict";

const QRCode = require("qrcode");
const { generateId } = require("../security");

function getConfig() {
  return {
    upiId: (process.env.DIRECT_UPI_ID || "").trim(),
    payeeName: (process.env.DIRECT_UPI_NAME || "DemoniX").trim()
  };
}

class DirectUpiAdapter {
  async createOrder({ orderId, planName, billingCycle, amountMinor, currency = "INR" }) {
    const cfg = getConfig();
    if (!cfg.upiId) {
      throw new Error("DIRECT_UPI_ID is not configured on the server.");
    }
    const amountInr = (Number(amountMinor) / 100).toFixed(2);
    const note = `ArchonCoreX ${planName} ${billingCycle} (${orderId})`;
    const upiUri =
      `upi://pay?pa=${encodeURIComponent(cfg.upiId)}` +
      `&pn=${encodeURIComponent(cfg.payeeName)}` +
      `&am=${encodeURIComponent(amountInr)}` +
      `&cu=${encodeURIComponent(currency)}` +
      `&tn=${encodeURIComponent(note)}`;

    const qrDataUrl = await QRCode.toDataURL(upiUri, { width: 240, margin: 1 });

    return {
      provider: "direct_upi",
      providerOrderId: `upi_${generateId("ord").slice(4)}`,
      checkoutUrl: "",
      upiUri,
      upiId: cfg.upiId,
      payeeName: cfg.payeeName,
      qrDataUrl,
      keyId: "",
      mode: "live",
      providerConfigured: true
    };
  }

  async createRefund() {
    return {
      providerRefundId: `upi_rfnd_${generateId("rf").slice(3)}`,
      status: "processing",
      providerConfigured: false
    };
  }

  async cancelSubscription() {
    return { cancelled: true, providerConfigured: false };
  }
}

module.exports = { DirectUpiAdapter };
