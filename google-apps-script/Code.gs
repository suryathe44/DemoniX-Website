/**
 * DemoniX & ArchonCoreX — Google Sheets Auto-Save & Email Automation
 * Paste this into Extensions -> Apps Script in your Google Sheet.
 * Set Script Property: WEBHOOK_SECRET = (same as GOOGLE_SHEETS_WEBHOOK_SECRET in Render)
 */

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents || "{}");
    var expectedSecret = PropertiesService.getScriptProperties().getProperty("WEBHOOK_SECRET") || "";
    if (expectedSecret && body.secret !== expectedSecret) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Unauthorized" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var d = body.data || {};
    var ts = body.timestamp || new Date().toISOString();
    var portalUrl = body.portalUrl || "https://demonix.site/portal";

    if (body.eventType === "customer_registered") {
      var custSheet = getOrCreateSheet(ss, "Customers", [
        "Timestamp", "User ID", "Name", "Email", "Auth Provider", "Email Verified"
      ]);
      custSheet.appendRow([ts, d.userId || "", d.name || "", d.email || "", d.authProvider || "local", String(Boolean(d.emailVerified))]);

      if (d.email) {
        var welcomeText = "Hi " + (d.name || "there") + ",\n\n" +
          "Your DemoniX account is ready.\n" +
          "Access your Customer Portal (API keys, billing, deployments): " + portalUrl + "\n\n" +
          "— DemoniX Team";
        MailApp.sendEmail({
          to: d.email,
          name: "DemoniX",
          replyTo: "demonix.site@gmail.com",
          subject: "Welcome to DemoniX & ArchonCoreX",
          body: welcomeText,
          htmlBody: "<div style='font-family:Arial,sans-serif;line-height:1.6;color:#111;'>" +
            "<p>Hi " + escapeHtml(d.name || "there") + ",</p>" +
            "<p>Your <strong>DemoniX</strong> account for <strong>ArchonCoreX</strong> is ready.</p>" +
            "<p><a href='" + escapeHtml(portalUrl) + "' style='display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:6px;'>Open Customer Portal</a></p>" +
            "<p style='color:#555;font-size:13px;'>Need help? Reply to this email or contact demonix.site@gmail.com</p>" +
            "<p>— DemoniX Team</p></div>"
        });
      }
    } else if (body.eventType === "payment_receipt_invoice") {
      var paySheet = getOrCreateSheet(ss, "Payments_Invoices", [
        "Timestamp", "Invoice Number", "Customer Email", "Customer Name", "Plan", "Billing Cycle",
        "Delivery Model", "Currency", "Total Amount", "Provider", "Payment Ref", "Period End", "Portal URL"
      ]);
      paySheet.appendRow([
        ts, d.invoiceNumber || "", d.email || "", d.name || "", d.planName || "", d.billingCycle || "",
        d.deliveryModel || "hosted_saas", d.currency || "INR", d.amountDisplay || "", d.provider || "",
        d.providerPaymentId || "", d.periodEnd || "", portalUrl
      ]);

      if (d.email) {
        var receiptText = "Hi " + (d.name || "Customer") + ",\n\n" +
          "Thank you! Your ArchonCoreX subscription is now active.\n\n" +
          "Reference: " + (d.invoiceNumber || "") + "\n" +
          "Plan: " + (d.planName || "") + " (" + (d.billingCycle || "") + ")\n" +
          "Delivery Model: " + (d.deliveryModel || "hosted_saas") + "\n" +
          "Amount: " + (d.amountDisplay || "") + "\n" +
          "Valid Until: " + (d.periodEnd || "") + "\n\n" +
          "Open your Customer Portal: " + portalUrl + "\n\n— DemoniX Team";
        MailApp.sendEmail({
          to: d.email,
          name: "DemoniX",
          replyTo: "demonix.site@gmail.com",
          subject: "Your ArchonCoreX " + (d.planName || "Plan") + " is Active (" + (d.invoiceNumber || "") + ")",
          body: receiptText,
          htmlBody: "<div style='font-family:Arial,sans-serif;line-height:1.6;color:#111;max-width:560px;'>" +
            "<p>Hi " + escapeHtml(d.name || "Customer") + ",</p>" +
            "<p>Thank you! Your <strong>ArchonCoreX " + escapeHtml(d.planName || "") + "</strong> subscription is now active.</p>" +
            "<table style='border-collapse:collapse;width:100%;margin:12px 0;font-size:14px;'>" +
            "<tr><td style='padding:6px 0;color:#555;'>Reference</td><td style='padding:6px 0;'><strong>" + escapeHtml(d.invoiceNumber || "") + "</strong></td></tr>" +
            "<tr><td style='padding:6px 0;color:#555;'>Plan</td><td style='padding:6px 0;'>" + escapeHtml((d.planName || "") + " (" + (d.billingCycle || "") + ")") + "</td></tr>" +
            "<tr><td style='padding:6px 0;color:#555;'>Delivery</td><td style='padding:6px 0;'>" + escapeHtml(d.deliveryModel || "hosted_saas") + "</td></tr>" +
            "<tr><td style='padding:6px 0;color:#555;'>Amount</td><td style='padding:6px 0;'>" + escapeHtml(d.amountDisplay || "") + "</td></tr>" +
            "<tr><td style='padding:6px 0;color:#555;'>Valid Until</td><td style='padding:6px 0;'>" + escapeHtml(d.periodEnd || "") + "</td></tr>" +
            "</table>" +
            "<p><a href='" + escapeHtml(portalUrl) + "' style='display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:6px;'>Open Customer Portal</a></p>" +
            "<p style='color:#555;font-size:13px;'>Questions? Reply to this email or write to demonix.site@gmail.com</p>" +
            "<p>— DemoniX Team</p></div>"
        });
      }
    } else if (body.eventType === "delivery_provisioned") {
      var delivSheet = getOrCreateSheet(ss, "Deliveries_Licenses", [
        "Timestamp", "Order ID", "Customer Email", "Organization", "Delivery Model",
        "Licence ID", "Deployments", "Portal URL"
      ]);
      delivSheet.appendRow([
        ts, d.orderId || "", d.email || "", d.organizationName || "", d.deliveryModel || "",
        d.licenseKeyId || "N/A (Hosted SaaS)", String(d.deploymentCount || 1), portalUrl
      ]);

      if (d.email && d.licenseKeyId) {
        MailApp.sendEmail({
          to: d.email,
          name: "DemoniX",
          replyTo: "demonix.site@gmail.com",
          subject: "Your ArchonCoreX Self-Hosted Licence (" + d.licenseKeyId + ")",
          body: "Hi,\n\nYour ArchonCoreX " + (d.deliveryModel || "") + " workspace and signed licence (" + d.licenseKeyId + ") are ready.\n" +
            "Open your Customer Portal to download your Docker deployment package: " + portalUrl + "\n\n— DemoniX Team",
          htmlBody: "<div style='font-family:Arial,sans-serif;line-height:1.6;color:#111;'>" +
            "<p>Hi,</p>" +
            "<p>Your ArchonCoreX <strong>" + escapeHtml(d.deliveryModel || "") + "</strong> workspace and signed licence (<code>" + escapeHtml(d.licenseKeyId) + "</code>) are ready.</p>" +
            "<p><a href='" + escapeHtml(portalUrl) + "' style='display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:6px;'>Download Package in Portal</a></p>" +
            "<p>— DemoniX Team</p></div>"
        });
      }
    } else if (body.eventType === "admin_alert") {
      var alertSheet = getOrCreateSheet(ss, "Admin_Alerts", [
        "Timestamp", "Event", "Admin Email", "Subject", "Summary"
      ]);
      alertSheet.appendRow([ts, d.eventKey || "", d.adminEmail || "", d.subject || "", d.summary || ""]);

      if (d.adminEmail) {
        MailApp.sendEmail({
          to: d.adminEmail,
          name: "DemoniX Alerts",
          subject: d.subject || "[DemoniX Admin] Notification",
          body: (d.summary || "") + "\n\nTimestamp: " + ts + "\nAdmin Console: https://demonix.site/admin"
        });
      }
    } else if (body.eventType === "subscription_expired") {
      if (d.email) {
        MailApp.sendEmail({
          to: d.email,
          name: "DemoniX",
          replyTo: "demonix.site@gmail.com",
          subject: "Your ArchonCoreX subscription has ended",
          body: "Hi " + (d.name || "Customer") + ",\n\n" +
            "Your ArchonCoreX (" + (d.planName || "") + ") subscription has expired.\n" +
            "Renew anytime in your Customer Portal: " + portalUrl + "\n\n— DemoniX Team"
        });
      }
    }

    return ContentService.createTextOutput(JSON.stringify({ ok: true }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getOrCreateSheet(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  }
  return sheet;
}
