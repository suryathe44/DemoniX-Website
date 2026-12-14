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
        MailApp.sendEmail({
          to: d.email,
          subject: "Welcome to DemoniX & ArchonCoreX",
          body: "Hi " + (d.name || "there") + ",\n\n" +
            "Your DemoniX account is ready.\n" +
            "Access your Customer Portal (API keys, billing, deployments): " + portalUrl + "\n\n" +
            "— DemoniX Team"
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
        MailApp.sendEmail({
          to: d.email,
          subject: "DemoniX Payment Receipt & Invoice " + (d.invoiceNumber || ""),
          body: "Hi " + (d.name || "Customer") + ",\n\n" +
            "Thank you! Your payment has been verified.\n\n" +
            "Invoice Number: " + (d.invoiceNumber || "") + "\n" +
            "Plan: " + (d.planName || "") + " (" + (d.billingCycle || "") + ")\n" +
            "Delivery Model: " + (d.deliveryModel || "hosted_saas") + "\n" +
            "Amount Paid: " + (d.amountDisplay || "") + "\n" +
            "Provider: " + (d.provider || "") + "\n" +
            "Payment Reference: " + (d.providerPaymentId || "") + "\n" +
            "Valid Until: " + (d.periodEnd || "") + "\n\n" +
            "Download your PDF invoice, API keys, and setup guide in your portal:\n" + portalUrl + "\n\n" +
            "— DemoniX Billing"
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
          subject: "Your ArchonCoreX Enterprise Licence (" + d.licenseKeyId + ") & Package",
          body: "Hi,\n\n" +
            "Your ArchonCoreX " + (d.deliveryModel || "") + " workspace and signed licence (" + d.licenseKeyId + ") are ready.\n" +
            "Log in to your Customer Portal to download your Docker deployment package and .lic file:\n" +
            portalUrl + "\n\n" +
            "— DemoniX Delivery"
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
          subject: d.subject || "[DemoniX Admin] Notification",
          body: (d.summary || "") + "\n\nTimestamp: " + ts + "\nAdmin Console: https://demonix.site/admin"
        });
      }
    } else if (body.eventType === "subscription_expired") {
      if (d.email) {
        MailApp.sendEmail({
          to: d.email,
          subject: "Your ArchonCoreX subscription has expired",
          body: "Hi " + (d.name || "Customer") + ",\n\n" +
            "Your ArchonCoreX (" + (d.planName || "") + ") subscription has expired.\n" +
            "Renew anytime in your Customer Portal: " + portalUrl + "\n\n— DemoniX Billing"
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

function getOrCreateSheet(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  }
  return sheet;
}
