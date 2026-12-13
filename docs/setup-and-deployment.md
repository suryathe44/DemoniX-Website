# DemoniX & ArchonCoreX SaaS — Setup, Deployment, Payment & Integration Guide

## 1. Local Setup Instructions
1. **Prerequisites**: Node.js `v22.5+` (uses built-in `node:sqlite`, `node:crypto`, `node:http`, `node:test` — zero external npm dependencies).
2. **Environment Configuration**:
   ```bash
   cp .env.example .env
   ```
   Set strong values for `SESSION_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `RAZORPAY_WEBHOOK_SECRET`, and `ARCHON_INTEGRATION_SECRET`.
3. **Database Migrations**:
   Migrations in `migrations/*.sql` run automatically and idempotently on server startup against `DATABASE_PATH` (default `./data/demonix.db`).
4. **Run Locally & Test**:
   ```bash
   npm test
   npm start
   ```
   Open `http://127.0.0.1:5175/` (DemoniX Home) and `http://127.0.0.1:5175/archoncorex` (ArchonCoreX SaaS).

---

## 2. Deployment Instructions (Render / Node Host)
- **Build Command**: *(none required — zero npm dependencies)*
- **Start Command**: `node server.js`
- **Required Environment Variables**:
  - `NODE_ENV=production`
  - `PORT=5175` (or Render's injected `PORT`)
  - `COOKIE_SECURE=true` (when served over HTTPS)
  - `DATABASE_PATH=/var/data/demonix.db` (mount a persistent disk so SQLite survives deploys)
  - `SESSION_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`
  - `PAYMENT_GATEWAY=razorpay`, `PAYMENT_MODE=test` (until live KYC is approved)
  - `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`
  - `ARCHON_INTEGRATION_SECRET`

---

## 3. Payment Gateway Setup Guide (Razorpay / Stripe)
1. **Keep in Test Mode** (`PAYMENT_MODE=test`) until business KYC is verified.
2. **Razorpay**:
   - Create Test API Keys in Razorpay Dashboard → Settings → API Keys (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`).
   - Add Webhook URL: `https://demonix.site/api/webhooks/razorpay`
   - Subscribe to events: `payment.captured`, `payment.failed`, `refund.processed`.
   - Copy the Webhook Secret into `RAZORPAY_WEBHOOK_SECRET`.
3. **Stripe (Optional)**:
   - Set `PAYMENT_GATEWAY=stripe`, `STRIPE_SECRET_KEY`, and `STRIPE_WEBHOOK_SECRET`.
   - Point webhook to `https://demonix.site/api/webhooks/stripe` for `checkout.session.completed`, `payment_intent.payment_failed`, `charge.refunded`.
4. **PayPal (Sandbox / International)**:
   - Set `PAYPAL_ENVIRONMENT=sandbox`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, and `PAYPAL_WEBHOOK_ID`.
   - Keep `PAYPAL_ACCOUNT_VERIFIED=false` until merchant eligibility is verified; enable via `PAYPAL_ACCOUNT_VERIFIED=true` or Admin Dashboard → Providers.
   - Point webhook to `https://demonix.site/api/webhooks/paypal` for `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.DENIED`, `PAYMENT.CAPTURE.REFUNDED`, `BILLING.SUBSCRIPTION.CANCELLED`.
5. **Security Guarantee**: Subscriptions are **never** activated from frontend redirects or success flags. Activation occurs only after server-side signature/capture verification or a signed gateway webhook (`/api/webhooks/razorpay`, `/api/webhooks/stripe`, or `/api/webhooks/paypal`).

---

## 4. ArchonCoreX FastAPI Backend Integration
DemoniX SaaS issues `arch_agt_...` and `arch_adm_...` keys compatible with `ArchonCoreX/core/auth.py`.

To enforce DemoniX subscription status and monthly API quotas from the ArchonCoreX FastAPI server without modifying ArchonCoreX's core security logic:
1. Configure `ARCHON_INTEGRATION_SECRET` identically on both services.
2. Call `POST /api/integration/archon/verify-key` from ArchonCoreX middleware/dependency:
   ```json
   {
     "apiKey": "arch_agt_...",
     "consume": true,
     "endpoint": "/v1/tool/execute"
   }
   ```
   with header `X-Integration-Secret: <ARCHON_INTEGRATION_SECRET>`.
3. Responses:
   - `200 OK`: `{ "valid": true, "tenant_id": "tenant_usr_...", "role": "agent", "plan": "startup-team", "monthly_quota": 500000, "usage_count": 1, "remaining_quota": 499999 }`
   - `401 / 403`: Invalid, revoked, expired key, suspended user, or inactive/expired subscription.
   - `429`: Monthly API quota exceeded.

---

## 5. Backup, Recovery, Monitoring & Payment Incident Response
- **Database Backups**: Back up `DATABASE_PATH` (`demonix.db`) on a daily schedule using SQLite `.backup` or snapshot of the Render persistent disk (`/var/data/`). Never commit `.db` files to Git.
- **Webhook Monitoring**: Review `/admin` → **Webhooks** for any `failed` events and `/admin` → **Audit Events** for all billing, refund, and plan changes.
- **Stripe Business Verification**: Keep `STRIPE_ACCOUNT_VERIFIED=false` until Stripe business eligibility/KYC is approved; the Smart Payment Router automatically blocks unverified Stripe routing.
- **Payment Incident Response**:
  1. Immediately disable the affected provider in `/admin` → **Providers & Coupons** (never silently switch providers on failed payments).
  2. Rotate `RAZORPAY_WEBHOOK_SECRET` / `STRIPE_WEBHOOK_SECRET` / `SESSION_SECRET` if compromise is suspected.
  3. Reconcile `orders`, `transactions`, and `webhook_events` before issuing manual refunds or entitlement adjustments.
