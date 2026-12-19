"use strict";

function selectPaymentProvider(db, { currency = "INR", country = "IN", requestedProvider = null }) {
  const curCode = String(currency || "INR").toUpperCase();
  const curRow = db.prepare("SELECT * FROM currencies WHERE code = ? AND is_active = 1").get(curCode);
  if (!curRow) {
    return { error: `Currency ${curCode} is not enabled.`, status: 400 };
  }

  const razorpay = db.prepare("SELECT * FROM payment_providers WHERE id = 'razorpay'").get();
  const stripe = db.prepare("SELECT * FROM payment_providers WHERE id = 'stripe'").get();
  const paypal = db.prepare("SELECT * FROM payment_providers WHERE id = 'paypal'").get();
  const dodo = db.prepare("SELECT * FROM payment_providers WHERE id = 'dodo'").get();

  function isEligible(providerRow, curField) {
    if (!providerRow || !providerRow.is_enabled) return false;
    if ((providerRow.id === "stripe" || providerRow.id === "paypal" || providerRow.id === "dodo") && !providerRow.account_verified) return false;
    if (curField && !curRow[curField]) return false;
    const supported = JSON.parse(providerRow.supported_currencies_json || "[]");
    return supported.includes(curCode);
  }

  if (requestedProvider) {
    const reqId = String(requestedProvider).toLowerCase();
    if (reqId === "razorpay") {
      if (!isEligible(razorpay, "razorpay_supported")) {
        return { error: `Razorpay is not available for ${curCode} or is disabled.`, status: 400 };
      }
      return { provider: "razorpay", currency: curRow };
    }
    if (reqId === "stripe") {
      if (!isEligible(stripe, "stripe_supported")) {
        return {
          error: "Stripe is not currently available (requires verified business account access and currency support).",
          status: 400
        };
      }
      return { provider: "stripe", currency: curRow };
    }
    if (reqId === "paypal") {
      if (!isEligible(paypal, null)) {
        return {
          error: `PayPal is not available for ${curCode} or requires verified merchant eligibility.`,
          status: 400
        };
      }
      return { provider: "paypal", currency: curRow };
    }
    if (reqId === "dodo") {
      if (!isEligible(dodo, null)) {
        return {
          error: `Dodo Payments is not available for ${curCode} or requires verified merchant eligibility.`,
          status: 400
        };
      }
      return { provider: "dodo", currency: curRow };
    }
    if (reqId === "direct_upi") {
      if (curCode !== "INR" || !process.env.DIRECT_UPI_ID) {
        return {
          error: "Direct UPI is only available for INR when DIRECT_UPI_ID is configured.",
          status: 400
        };
      }
      return { provider: "direct_upi", currency: curRow };
    }
    return { error: "Unsupported payment provider.", status: 400 };
  }

  // Automatic Smart Routing:
  // 1. Indian INR transactions -> Razorpay by default
  if (curCode === "INR" && String(country || "IN").toUpperCase() === "IN") {
    if (isEligible(razorpay, "razorpay_supported")) {
      return { provider: "razorpay", currency: curRow };
    }
    if (isEligible(stripe, "stripe_supported")) {
      return { provider: "stripe", currency: curRow };
    }
    return { error: "No eligible payment provider is enabled for INR.", status: 503 };
  }

  // 2. International / non-INR transactions -> Stripe when verified & enabled
  if (isEligible(stripe, "stripe_supported")) {
    return { provider: "stripe", currency: curRow };
  }
  if (curCode === "INR" && isEligible(razorpay, "razorpay_supported")) {
    return { provider: "razorpay", currency: curRow };
  }

  return {
    error: `International ${curCode} checkout requires Stripe business account verification. Please switch to INR or contact sales.`,
    status: 400
  };
}

module.exports = { selectPaymentProvider };
