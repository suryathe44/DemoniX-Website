"use strict";

function getBusinessInfo() {
  return {
    legalName: process.env.BUSINESS_LEGAL_NAME || "DemoniX",
    address: process.env.BUSINESS_ADDRESS || "India",
    email: process.env.BUSINESS_EMAIL || "demonix.site@gmail.com",
    taxLabel: process.env.BUSINESS_TAX_LABEL || "Tax",
    taxId: process.env.BUSINESS_TAX_ID || ""
  };
}

function escapePdfText(str) {
  return String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/[^\x20-\x7E]/g, "?");
}

function formatMoney(minor, currency) {
  const major = (Number(minor || 0) / 100).toFixed(2);
  return `${currency || "INR"} ${major}`;
}

function renderInvoicePdf(invoice, user) {
  const biz = invoice.business_info_json && invoice.business_info_json !== "{}"
    ? JSON.parse(invoice.business_info_json)
    : getBusinessInfo();
  const cust = invoice.customer_billing_json && invoice.customer_billing_json !== "{}"
    ? JSON.parse(invoice.customer_billing_json)
    : { name: user.name, email: user.email, company: user.company, address: user.billing_address, tax_id: user.tax_id };

  const lines = [
    `${biz.legalName} — OFFICIAL TAX/BILLING INVOICE`,
    `Invoice Number: ${invoice.invoice_number}`,
    `Status: ${String(invoice.status).toUpperCase()}`,
    `Issued At: ${invoice.issued_at}`,
    `------------------------------------------------------------`,
    `FROM: ${biz.legalName} (${biz.email})`,
    `Address: ${biz.address}`,
    biz.taxId ? `${biz.taxLabel} ID: ${biz.taxId}` : `${biz.taxLabel} Registration: Not applicable / Configurable`,
    `------------------------------------------------------------`,
    `BILL TO: ${cust.name || ""} (${cust.email || ""})`,
    cust.company ? `Company: ${cust.company}` : `Company: Individual`,
    cust.address ? `Address: ${cust.address}` : `Address: N/A`,
    cust.tax_id ? `Customer Tax ID: ${cust.tax_id}` : `Customer Tax ID: N/A`,
    `------------------------------------------------------------`,
    `Product: ArchonCoreX SaaS`,
    `Billing Period: ${invoice.billing_period_start.slice(0, 10)} to ${invoice.billing_period_end.slice(0, 10)}`,
    `Payment Provider: ${String(invoice.provider || "razorpay").toUpperCase()}`,
    `Transaction Ref: ${invoice.transaction_id || invoice.payment_id}`,
    `------------------------------------------------------------`,
    `Subtotal: ${formatMoney(invoice.subtotal_minor || invoice.amount_inr * 100, invoice.currency)}`,
    `Discount: -${formatMoney(invoice.discount_minor || 0, invoice.currency)}`,
    `Tax: ${formatMoney(invoice.tax_minor || 0, invoice.currency)}`,
    `TOTAL PAID: ${formatMoney(invoice.subtotal_minor ? (invoice.subtotal_minor - (invoice.discount_minor || 0) + (invoice.tax_minor || 0)) : invoice.amount_inr * 100, invoice.currency)}`,
    `------------------------------------------------------------`,
    `Standard product updates are included during active subscription.`
  ];

  const streamCommands = ["BT", "/F1 11 Tf", "50 760 Td", "16 TL"];
  for (const line of lines) {
    streamCommands.push(`(${escapePdfText(line)}) Tj T*`);
  }
  streamCommands.push("ET");
  const stream = streamCommands.join("\n");

  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${Buffer.byteLength(stream, "utf8")} >> stream\n${stream}\nendstream endobj`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj"
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj + "\n";
  }
  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

module.exports = { getBusinessInfo, renderInvoicePdf };
