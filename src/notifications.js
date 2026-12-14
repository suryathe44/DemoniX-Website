"use strict";

const { generateId, nowIso } = require("./security");

const TEMPLATES = {
  payment_succeeded: (ctx) => ({
    subject: `Payment confirmed for ArchonCoreX (${ctx.orderId})`,
    body: `Your payment of ${ctx.amountDisplay} via ${ctx.provider} was verified. Reference: ${ctx.paymentId}.`
  }),
  payment_failed: (ctx) => ({
    subject: `Action required: Payment failed for ArchonCoreX`,
    body: `Your payment attempt (${ctx.orderId}) via ${ctx.provider} failed: ${ctx.reason}. Your subscription is in grace period.`
  }),
  subscription_activated: (ctx) => ({
    subject: `ArchonCoreX ${ctx.planName} subscription is now active`,
    body: `Your ${ctx.planName} (${ctx.billingCycle}) subscription is active until ${ctx.periodEnd}. Standard product updates are included.`
  }),
  subscription_renewed: (ctx) => ({
    subject: `ArchonCoreX subscription renewed`,
    body: `Your ${ctx.planName} subscription has been renewed through ${ctx.periodEnd}.`
  }),
  upcoming_renewal: (ctx) => ({
    subject: `Upcoming ArchonCoreX renewal notice`,
    body: `Your ${ctx.planName} subscription is scheduled to renew on ${ctx.periodEnd}.`
  }),
  subscription_cancelled: (ctx) => ({
    subject: `ArchonCoreX subscription cancelled`,
    body: `Your ${ctx.planName} subscription has been cancelled. Access remains governed by your current period end.`
  }),
  refund_initiated: (ctx) => ({
    subject: `Refund initiated for ${ctx.orderId}`,
    body: `A refund of ${ctx.amountDisplay} has been initiated with ${ctx.provider}. Status: ${ctx.status}.`
  }),
  refund_completed: (ctx) => ({
    subject: `Refund completed for ${ctx.orderId}`,
    body: `Your refund of ${ctx.amountDisplay} has been confirmed by ${ctx.provider}.`
  }),
  invoice_generated: (ctx) => ({
    subject: `Invoice ${ctx.invoiceNumber} issued by DemoniX`,
    body: `Invoice ${ctx.invoiceNumber} for ${ctx.amountDisplay} has been issued and is available in your billing portal.`
  }),
  subscription_expired: (ctx) => ({
    subject: `ArchonCoreX subscription expired`,
    body: `Your ${ctx.planName} subscription has expired. Renew in the DemoniX Customer Portal to restore API access.`
  }),
  welcome_provisioned: (ctx) => ({
    subject: `Welcome to ArchonCoreX — ${ctx.organizationName} (${ctx.deliveryModel}) is ready`,
    body: `Your ${ctx.planName} workspace for ${ctx.organizationName} (${ctx.deliveryModel}) has been provisioned. Visit your DemoniX Customer Portal to manage deployments and API keys.`
  }),
  license_available: (ctx) => ({
    subject: `Your ArchonCoreX Enterprise Licence (${ctx.licenseKeyId}) is ready`,
    body: `Your signed licence (${ctx.licenseKeyId}) for ${ctx.deliveryModel} deployment is available for authenticated download in your DemoniX Customer Portal: ${ctx.dashboardUrl}`
  })
};

function sendTransactionalEmail(db, { userId = null, toEmail, templateKey, context = {} }) {
  const builder = TEMPLATES[templateKey];
  if (!builder || !toEmail) return null;

  const { subject, body } = builder(context);
  const id = generateId("eml");
  const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER);
  const status = smtpConfigured ? "queued" : "logged";

  db.prepare(`
    INSERT INTO email_notifications (id, user_id, to_email, template_key, subject, body_preview, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, toEmail, templateKey, subject, body, status, nowIso());

  return { id, templateKey, subject, status };
}

module.exports = { sendTransactionalEmail, TEMPLATES };
