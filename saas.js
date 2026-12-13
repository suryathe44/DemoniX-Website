"use strict";

(function () {
  const page = document.body.dataset.page || "";
  let billingCycle = "monthly";
  let selectedCurrency = "INR";
  let cachedPlans = [];
  let cachedChangelog = [];

  const CURRENCY_SYMBOLS = { INR: "₹", USD: "$", EUR: "€", GBP: "£" };

  async function api(url, options = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function showAlert(id, message, type = "info") {
    const box = document.getElementById(id);
    if (!box) return;
    box.textContent = message;
    box.className = "alert-box" + (type === "error" ? " is-error" : type === "success" ? " is-success" : "");
    box.hidden = false;
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else node.setAttribute(k, v);
    }
    for (const child of children) {
      if (typeof child === "string") node.appendChild(document.createTextNode(child));
      else if (child) node.appendChild(child);
    }
    return node;
  }

  function formatMoney(major, currency = "INR") {
    const sym = CURRENCY_SYMBOLS[currency] || `${currency} `;
    return `${sym}${Number(major || 0).toLocaleString("en-IN")}`;
  }

  function formatMinor(minor, currency = "INR") {
    const sym = CURRENCY_SYMBOLS[currency] || `${currency} `;
    return `${sym}${(Number(minor || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function statusPill(status) {
    return el("span", { class: `status-pill status-${status}`, text: String(status).replace(/_/g, " ") });
  }

  // --- Pricing Renderer (shared by /archoncorex and /pricing) ---
  function getPlanDisplayPrice(plan) {
    if (selectedCurrency === "INR") {
      return billingCycle === "annual" ? plan.price_annual_inr : plan.price_monthly_inr;
    }
    const map = plan.currency_prices || {};
    return map[selectedCurrency] ? map[selectedCurrency][billingCycle] : 0;
  }

  function renderPlans() {
    const container = document.getElementById("pricing-cards");
    if (!container) return;
    container.textContent = "";

    for (const plan of cachedPlans) {
      const isFeatured = plan.slug === "startup-team";
      const card = el("article", { class: `pricing-card${isFeatured ? " is-featured" : ""}` });
      card.appendChild(el("h3", { text: plan.name }));
      card.appendChild(el("p", { class: "pricing-tagline", text: plan.tagline }));

      const amountBox = el("div", { class: "pricing-amount" });
      if (plan.is_custom_pricing) {
        amountBox.textContent = "Custom ";
        amountBox.appendChild(el("small", { text: "/ annual" }));
      } else {
        const price = getPlanDisplayPrice(plan);
        amountBox.textContent = formatMoney(price, selectedCurrency) + " ";
        amountBox.appendChild(el("small", { text: billingCycle === "annual" ? "/ year" : "/ month" }));
      }
      card.appendChild(amountBox);

      const specs = el("ul", { class: "pricing-specs" });
      specs.appendChild(el("li", { text: `${Number(plan.api_limit_monthly).toLocaleString("en-IN")} API calls / month` }));
      specs.appendChild(el("li", { text: `Up to ${plan.max_agents} agents · ${plan.max_users} users` }));
      specs.appendChild(el("li", { text: plan.dashboard_access }));
      specs.appendChild(el("li", { text: `${plan.audit_retention_days}-day audit retention` }));
      specs.appendChild(el("li", { text: plan.approval_workflows }));
      specs.appendChild(el("li", { text: plan.support_level }));
      specs.appendChild(el("li", { text: plan.deployment_options }));
      if (plan.includes_standard_updates) {
        specs.appendChild(el("li", { text: "Standard product updates included" }));
      }
      card.appendChild(specs);

      if (plan.is_custom_pricing) {
        card.appendChild(el("a", { class: "site-button site-button-outline", href: "/enterprise", text: "Contact Sales" }));
      } else {
        const btn = el("button", {
          type: "button",
          class: `site-button ${isFeatured ? "site-button-accent" : "site-button-outline"}`,
          text: `Choose ${plan.name}`
        });
        btn.addEventListener("click", () => startCheckout(plan));
        card.appendChild(btn);
      }
      container.appendChild(card);
    }
  }

  async function startCheckout(plan) {
    if (page === "archoncorex") {
      window.location.href = `/pricing?plan=${encodeURIComponent(plan.slug)}&cycle=${billingCycle}`;
      return;
    }
    try {
      const me = await api("/api/auth/me");
      if (!me.user) {
        window.location.href = `/portal?next=/pricing`;
        return;
      }
      const couponInput = document.getElementById("pricing-coupon");
      const couponCode = couponInput ? couponInput.value.trim() : "";
      const provSelect = document.getElementById("pricing-provider");
      const provider = provSelect && provSelect.value ? provSelect.value : null;
      const idempotencyKey = `chk_${me.user.id}_${plan.slug}_${billingCycle}_${selectedCurrency}_${provider || "auto"}_${Date.now()}`;
      const res = await api("/api/billing/checkout", {
        method: "POST",
        body: JSON.stringify({
          planSlug: plan.slug,
          billingCycle,
          currency: selectedCurrency,
          provider,
          couponCode,
          idempotencyKey
        })
      });
      const c = res.checkout;
      if (c.checkoutUrl) {
        window.location.href = c.checkoutUrl;
        return;
      }
      if (c.provider === "razorpay" && c.providerConfigured && typeof window.Razorpay === "function") {
        const rzp = new window.Razorpay({
          key: c.keyId,
          amount: c.totalMinor,
          currency: c.currency,
          name: "DemoniX",
          description: `ArchonCoreX — ${c.planName} (${c.billingCycle})`,
          order_id: c.providerOrderId,
          prefill: {
            name: me.user.name || "",
            email: me.user.email || ""
          },
          theme: { color: "#246bff" },
          handler: async function (response) {
            try {
              const verifyRes = await api("/api/billing/verify", {
                method: "POST",
                body: JSON.stringify({
                  orderId: response.razorpay_order_id,
                  paymentId: response.razorpay_payment_id,
                  signature: response.razorpay_signature
                })
              });
              if (verifyRes.activated) {
                showAlert("pricing-alert", "Payment verified! Subscription activated. Redirecting to Customer Portal...", "success");
                setTimeout(() => { window.location.href = "/portal"; }, 1200);
              }
            } catch (err) {
              showAlert("pricing-alert", `Verification failed: ${err.message}`, "error");
            }
          },
          modal: {
            ondismiss: function () {
              showAlert("pricing-alert", "Payment modal closed. Order remains pending until payment is completed.", "info");
            }
          }
        });
        rzp.on("payment.failed", function (resp) {
          const msg = (resp && resp.error && resp.error.description) || "Payment failed. Please try again.";
          showAlert("pricing-alert", `Payment failed: ${msg}`, "error");
        });
        rzp.open();
        return;
      }
      const panel = document.getElementById("checkout-sandbox-panel");
      const summary = document.getElementById("checkout-summary");
      if (panel && summary) {
        const renewalInfo = c.renewalTotalMinor && c.discountMinor > 0
          ? ` · Subsequent Renewal: ${formatMinor(c.renewalTotalMinor, c.currency)}`
          : "";
        summary.textContent = `Plan: ${c.planName} (${c.billingCycle}) · Provider: ${c.provider.toUpperCase()} · Original: ${formatMinor(c.subtotalMinor, c.currency)} · Discount: -${formatMinor(c.discountMinor, c.currency)} · Tax: ${formatMinor(c.taxMinor, c.currency)} · Final First-Period Total: ${formatMinor(c.totalMinor, c.currency)}${renewalInfo} · Order ID: ${c.orderId}`;
        panel.hidden = false;
        panel.scrollIntoView({ behavior: "smooth" });
      }
    } catch (err) {
      showAlert("pricing-alert", err.message, "error");
    }
  }

  async function initPricing() {
    document.querySelectorAll("[data-billing-cycle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        billingCycle = btn.dataset.billingCycle;
        document.querySelectorAll("[data-billing-cycle]").forEach((b) => b.classList.toggle("is-active", b === btn));
        renderPlans();
      });
    });

    const curSelect = document.getElementById("pricing-currency");
    if (curSelect) {
      curSelect.addEventListener("change", () => {
        selectedCurrency = curSelect.value;
        renderPlans();
      });
    }

    const cancelBtn = document.getElementById("btn-cancel-checkout");
    if (cancelBtn) {
      cancelBtn.addEventListener("click", () => {
        const panel = document.getElementById("checkout-sandbox-panel");
        if (panel) panel.hidden = true;
      });
    }

    const couponInput = document.getElementById("pricing-coupon");
    async function refreshPricePreview() {
      const previewPanel = document.getElementById("price-preview-panel");
      if (!previewPanel || !couponInput) return;
      const code = couponInput.value.trim().toUpperCase();
      if (!code) {
        previewPanel.hidden = true;
        return;
      }
      const samplePlan = cachedPlans.find((p) => !p.is_custom_pricing);
      if (!samplePlan) return;
      try {
        const p = await api("/api/billing/preview", {
          method: "POST",
          body: JSON.stringify({
            planSlug: samplePlan.slug,
            billingCycle,
            currency: selectedCurrency,
            couponCode: code
          })
        });
        const remText = p.remainingRedemptions !== null ? ` (${p.remainingRedemptions} of ${p.maxRedemptions} remaining)` : "";
        previewPanel.textContent = `Coupon ${code}${remText} preview on ${samplePlan.name}: Original ${formatMinor(p.subtotalMinor, selectedCurrency)} → Discount -${formatMinor(p.discountMinor, selectedCurrency)} → First-Period Total (incl. tax) ${formatMinor(p.totalMinor, selectedCurrency)} · Subsequent Renewals: ${formatMinor(p.renewalTotalMinor, selectedCurrency)}.`;
        previewPanel.hidden = false;
      } catch (err) {
        previewPanel.textContent = err.message;
        previewPanel.hidden = false;
      }
    }

    if (couponInput) {
      couponInput.addEventListener("change", refreshPricePreview);
      couponInput.addEventListener("blur", refreshPricePreview);
    }

    try {
      const data = await api("/api/plans");
      cachedPlans = data.plans || [];
      const banner = document.getElementById("campaign-banner");
      if (banner && data.foundingCampaign) {
        const fc = data.foundingCampaign;
        if (fc.campaignStatus === "active" && fc.remainingRedemptions > 0) {
          banner.textContent = `Founding Customer Campaign (${fc.code}): ${fc.discountPercent}% off your first billing period across Developer, Startup Team, Business & Business Plus — ${fc.remainingRedemptions} of ${fc.maxRedemptions} redemptions remaining. Enterprise requires admin approval.`;
          banner.hidden = false;
        } else if (fc.campaignStatus === "paused") {
          banner.textContent = `Founding Customer Campaign (${fc.code}) is currently paused.`;
          banner.hidden = false;
        }
      }
      renderPlans();
    } catch (err) {
      showAlert("pricing-alert", err.message, "error");
    }
  }

  // --- ArchonCoreX SOC Preview Tabs ---
  function initSocPreview() {
    const body = document.getElementById("soc-preview-body");
    const title = document.getElementById("soc-preview-title");
    if (!body || !title) return;

    const views = {
      agents: {
        title: "GET /v1/monitoring/agents · Live Console Preview",
        rows: [
          ["agent_bionic_qwen3", "Calls: 142 · Blocks: 4 · DLP Hits: 1 · Burst: Normal", "HEALTHY", "tag-allow"],
          ["agent_mcp_researcher", "Calls: 89 · Blocks: 7 · Taint: ACTIVE · Approvals: 2", "TAINTED", "tag-approve"],
          ["agent_invoice_bot", "Calls: 31 · Blocks: 0 · Latency p95: 4.2ms", "HEALTHY", "tag-allow"]
        ]
      },
      simulator: {
        title: "POST /v1/policy/simulate · Dry-Run Simulator Preview",
        rows: [
          ["tool: http_post", "url: https://unknown.example · session: tainted", "DENY (taint_policy)", "tag-deny"],
          ["tool: send_email", "recipient: partner.example · dlp: clean", "REQUIRE_APPROVAL", "tag-approve"],
          ["tool: read_file", "path: ./sandbox_workspace/notes.txt", "ALLOW (policy_v1)", "tag-allow"]
        ]
      },
      audit: {
        title: "GET /v1/audit/verify · Hash-Chained Audit Ledger",
        rows: [
          ["seq #1042", "prev: 9f8a...c12 -> curr: 4b7e...90a · http_post DENY", "VERIFIED", "tag-allow"],
          ["seq #1041", "prev: 31cd...e08 -> curr: 9f8a...c12 · http_get TAINT", "VERIFIED", "tag-allow"],
          ["chain_status", "0 tampered entries · Tenant isolation active", "INTACT", "tag-cyan"]
        ]
      }
    };

    document.querySelectorAll("[data-soc-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-soc-tab]").forEach((b) => b.classList.toggle("is-active", b === btn));
        const view = views[btn.dataset.socTab] || views.agents;
        title.textContent = view.title;
        body.textContent = "";
        for (const [col1, col2, tag, cls] of view.rows) {
          body.appendChild(
            el("div", { class: "console-row" }, [
              el("span", { text: col1 }),
              el("span", { text: col2 }),
              el("span", { class: cls, text: tag })
            ])
          );
        }
      });
    });
  }

  // --- Customer Portal (/portal) ---
  async function initPortal() {
    const authView = document.getElementById("auth-view");
    const dashView = document.getElementById("dashboard-view");
    const logoutBtn = document.getElementById("btn-logout");
    const adminLink = document.getElementById("nav-admin-link");
    let activeSubId = null;

    document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-auth-tab]").forEach((b) => b.classList.toggle("is-active", b === btn));
        const t = btn.dataset.authTab;
        document.getElementById("form-login").hidden = t !== "login";
        document.getElementById("form-register").hidden = t !== "register";
        document.getElementById("form-verify").hidden = t !== "verify";
        document.getElementById("form-forgot").hidden = t !== "reset";
        document.getElementById("form-reset").hidden = t !== "reset";
      });
    });

    const portalTabs = ["keys", "billing", "subscription", "account", "security", "support"];
    document.querySelectorAll("[data-portal-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-portal-tab]").forEach((b) => b.classList.toggle("is-active", b === btn));
        const t = btn.dataset.portalTab;
        for (const tabName of portalTabs) {
          const panel = document.getElementById(`tab-${tabName}`);
          if (panel) panel.hidden = tabName !== t;
        }
      });
    });

    async function loadDashboard() {
      try {
        const me = await api("/api/auth/me");
        if (!me.user) {
          authView.hidden = false;
          dashView.hidden = true;
          logoutBtn.hidden = true;
          adminLink.hidden = true;
          return;
        }
        const dash = await api("/api/portal/dashboard");
        authView.hidden = true;
        dashView.hidden = false;
        logoutBtn.hidden = false;
        adminLink.hidden = dash.user.role !== "admin";

        document.getElementById("dash-user-name").textContent = dash.user.name + (dash.user.company ? ` (${dash.user.company})` : "");
        document.getElementById("dash-user-email").textContent = `${dash.user.email} · ${dash.user.country} / ${dash.user.preferred_currency}`;
        document.getElementById("dash-user-verified").textContent = dash.user.email_verified ? "Email verified ✓" : "Email pending verification";

        // Populate profile form
        document.getElementById("prof-name").value = dash.user.name || "";
        document.getElementById("prof-company").value = dash.user.company || "";
        document.getElementById("prof-country").value = dash.user.country || "IN";
        document.getElementById("prof-currency").value = dash.user.preferred_currency || "INR";
        document.getElementById("prof-address").value = dash.user.billing_address || "";
        document.getElementById("prof-tax").value = dash.user.tax_id || "";

        const sub = dash.subscription;
        activeSubId = sub ? sub.id : null;
        const cancelSubBtn = document.getElementById("btn-cancel-sub");
        if (sub) {
          document.getElementById("dash-plan-name").textContent = `${sub.plan_name} (${sub.billing_cycle})`;
          document.getElementById("dash-plan-status").textContent =
            `Status: ${sub.status} · Provider: ${String(sub.gateway || "").toUpperCase()}` +
            (sub.current_period_end ? ` · Ends ${sub.current_period_end.slice(0, 10)}` : "");
          cancelSubBtn.hidden = sub.status !== "active";
          cancelSubBtn.onclick = async () => {
            try {
              await api("/api/billing/cancel", { method: "POST", body: JSON.stringify({ subscriptionId: sub.id }) });
              showAlert("portal-alert", "Subscription cancelled.", "success");
              loadDashboard();
            } catch (err) {
              showAlert("portal-alert", err.message, "error");
            }
          };
        } else {
          document.getElementById("dash-plan-name").textContent = "No active subscription";
          document.getElementById("dash-plan-status").textContent = "Select a plan on /pricing to issue API keys.";
          cancelSubBtn.hidden = true;
        }

        const used = dash.usage.monthly_calls || 0;
        const limit = dash.usage.monthly_limit || 0;
        document.getElementById("dash-usage-text").textContent = `${used.toLocaleString("en-IN")} / ${limit.toLocaleString("en-IN")}`;
        const pct = limit > 0 ? Math.min((used / limit) * 100, 100) : 0;
        document.getElementById("dash-usage-bar").style.width = `${pct}%`;

        // API Keys
        const keysBody = document.getElementById("keys-tbody");
        keysBody.textContent = "";
        for (const k of dash.apiKeys) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: k.name }));
          tr.appendChild(el("td", { text: k.key_prefix }));
          tr.appendChild(el("td", { text: k.role }));
          tr.appendChild(el("td", {}, [statusPill(k.status)]));
          tr.appendChild(el("td", { text: String(k.usage_count) }));
          const actionsTd = el("td");
          if (k.status === "active") {
            const rotBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Rotate" });
            rotBtn.addEventListener("click", async () => {
              try {
                const res = await api(`/api/keys/${k.id}/rotate`, { method: "POST", body: "{}" });
                const secBox = document.getElementById("new-key-secret");
                secBox.textContent = `New rotated secret (copy now, shown once): ${res.rawSecret}`;
                secBox.hidden = false;
                loadDashboard();
              } catch (err) {
                showAlert("portal-alert", err.message, "error");
              }
            });
            const revBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Revoke" });
            revBtn.addEventListener("click", async () => {
              try {
                await api(`/api/keys/${k.id}/revoke`, { method: "POST", body: JSON.stringify({ reason: "Revoked in portal" }) });
                loadDashboard();
              } catch (err) {
                showAlert("portal-alert", err.message, "error");
              }
            });
            actionsTd.appendChild(rotBtn);
            actionsTd.appendChild(revBtn);
          } else {
            actionsTd.textContent = k.revocation_reason || "—";
          }
          tr.appendChild(actionsTd);
          keysBody.appendChild(tr);
        }

        // Invoices with PDF download
        const invBody = document.getElementById("invoices-tbody");
        invBody.textContent = "";
        for (const inv of dash.invoices) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: inv.invoice_number }));
          tr.appendChild(el("td", { text: inv.subtotal_minor ? formatMinor(inv.subtotal_minor - (inv.discount_minor || 0) + (inv.tax_minor || 0), inv.currency) : formatMoney(inv.amount_inr, inv.currency) }));
          tr.appendChild(el("td", {}, [statusPill(inv.status)]));
          tr.appendChild(el("td", { text: `${inv.billing_period_start.slice(0, 10)} → ${inv.billing_period_end.slice(0, 10)}` }));
          tr.appendChild(el("td", { text: inv.issued_at.slice(0, 10) }));
          tr.appendChild(el("td", {}, [el("a", { class: "site-button site-button-outline site-button-sm", href: `/api/invoices/${inv.id}/pdf`, text: "Download PDF" })]));
          invBody.appendChild(tr);
        }

        // Transactions + Refund Request
        const payBody = document.getElementById("payments-tbody");
        payBody.textContent = "";
        for (const t of dash.transactions || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: t.id }));
          tr.appendChild(el("td", { text: String(t.provider).toUpperCase() }));
          tr.appendChild(el("td", { text: formatMinor(t.amount_minor, t.currency) }));
          tr.appendChild(el("td", {}, [statusPill(t.status)]));
          tr.appendChild(el("td", { text: t.created_at.slice(0, 10) }));
          const tdAct = el("td");
          if (t.status === "captured") {
            const refBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Request Refund" });
            refBtn.addEventListener("click", async () => {
              try {
                await api("/api/billing/refund-request", {
                  method: "POST",
                  body: JSON.stringify({ transactionId: t.id, reason: "Customer requested refund via portal" })
                });
                showAlert("portal-alert", "Refund request submitted for admin review.", "success");
                loadDashboard();
              } catch (err) {
                showAlert("portal-alert", err.message, "error");
              }
            });
            tdAct.appendChild(refBtn);
          }
          tr.appendChild(tdAct);
          payBody.appendChild(tr);
        }

        // Refunds
        const refBody = document.getElementById("refunds-tbody");
        refBody.textContent = "";
        for (const r of dash.refunds || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: r.id }));
          tr.appendChild(el("td", { text: formatMinor(r.amount_minor, r.currency) }));
          tr.appendChild(el("td", {}, [statusPill(r.status)]));
          tr.appendChild(el("td", { text: r.reason }));
          tr.appendChild(el("td", { text: r.created_at.slice(0, 10) }));
          refBody.appendChild(tr);
        }

        // Security: Active Sessions & Subscription Events
        const sesBody = document.getElementById("sessions-tbody");
        sesBody.textContent = "";
        for (const s of dash.activeSessions || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: s.id }));
          tr.appendChild(el("td", { text: s.ip_address || "—" }));
          tr.appendChild(el("td", { text: s.expires_at.slice(0, 10) }));
          tr.appendChild(el("td", { text: s.created_at.slice(0, 10) }));
          sesBody.appendChild(tr);
        }

        const sevBody = document.getElementById("sub-events-tbody");
        sevBody.textContent = "";
        for (const ev of dash.subscriptionEvents || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: ev.from_state }));
          tr.appendChild(el("td", { text: ev.to_state }));
          tr.appendChild(el("td", { text: ev.reason || "—" }));
          tr.appendChild(el("td", { text: ev.created_at.slice(0, 19).replace("T", " ") }));
          sevBody.appendChild(tr);
        }

        // Support
        const supBody = document.getElementById("support-tbody");
        supBody.textContent = "";
        for (const s of dash.supportRequests) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: s.subject }));
          tr.appendChild(el("td", { text: s.priority }));
          tr.appendChild(el("td", {}, [statusPill(s.status)]));
          tr.appendChild(el("td", { text: s.admin_notes || "—" }));
          tr.appendChild(el("td", { text: s.created_at.slice(0, 10) }));
          supBody.appendChild(tr);
        }
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    }

    document.getElementById("form-login").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({
            email: document.getElementById("login-email").value,
            password: document.getElementById("login-password").value
          })
        });
        showAlert("portal-alert", "Signed in successfully.", "success");
        loadDashboard();
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    document.getElementById("form-register").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await api("/api/auth/register", {
          method: "POST",
          body: JSON.stringify({
            name: document.getElementById("reg-name").value,
            company: document.getElementById("reg-company").value,
            email: document.getElementById("reg-email").value,
            password: document.getElementById("reg-password").value
          })
        });
        const tokMsg = res.verificationToken ? ` Verification token (sandbox): ${res.verificationToken}` : "";
        showAlert("portal-alert", "Account created." + tokMsg, "success");
        loadDashboard();
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    document.getElementById("form-verify").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/auth/verify-email", {
          method: "POST",
          body: JSON.stringify({ token: document.getElementById("verify-token").value })
        });
        showAlert("portal-alert", "Email verified successfully. You can sign in.", "success");
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    document.getElementById("form-forgot").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await api("/api/auth/forgot-password", {
          method: "POST",
          body: JSON.stringify({ email: document.getElementById("forgot-email").value })
        });
        const tokMsg = res.resetToken ? ` Reset token (sandbox): ${res.resetToken}` : "";
        showAlert("portal-alert", res.message + tokMsg, "success");
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    document.getElementById("form-reset").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await api("/api/auth/reset-password", {
          method: "POST",
          body: JSON.stringify({
            token: document.getElementById("reset-token").value,
            newPassword: document.getElementById("reset-password").value
          })
        });
        showAlert("portal-alert", res.message, "success");
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    document.getElementById("form-create-key").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await api("/api/keys", {
          method: "POST",
          body: JSON.stringify({
            name: document.getElementById("key-name").value,
            role: document.getElementById("key-role").value
          })
        });
        const secBox = document.getElementById("new-key-secret");
        secBox.textContent = `New API Key Secret (copy now — displayed only once): ${res.rawSecret}`;
        secBox.hidden = false;
        document.getElementById("key-name").value = "";
        loadDashboard();
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    document.getElementById("form-change-plan").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!activeSubId) {
        showAlert("portal-alert", "No active subscription to modify.", "error");
        return;
      }
      try {
        const res = await api("/api/billing/change-plan", {
          method: "POST",
          body: JSON.stringify({
            subscriptionId: activeSubId,
            targetPlanSlug: document.getElementById("change-plan-select").value
          })
        });
        showAlert("portal-alert", `Subscription ${res.direction} applied.`, "success");
        loadDashboard();
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    document.getElementById("form-profile").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/portal/profile", {
          method: "PUT",
          body: JSON.stringify({
            name: document.getElementById("prof-name").value,
            company: document.getElementById("prof-company").value,
            country: document.getElementById("prof-country").value,
            preferred_currency: document.getElementById("prof-currency").value,
            billing_address: document.getElementById("prof-address").value,
            tax_id: document.getElementById("prof-tax").value
          })
        });
        showAlert("portal-alert", "Billing profile updated.", "success");
        loadDashboard();
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    document.getElementById("form-support").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/portal/support", {
          method: "POST",
          body: JSON.stringify({
            subject: document.getElementById("sup-subject").value,
            priority: document.getElementById("sup-priority").value,
            message: document.getElementById("sup-message").value
          })
        });
        document.getElementById("form-support").reset();
        showAlert("portal-alert", "Support request submitted.", "success");
        loadDashboard();
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
    });

    logoutBtn.addEventListener("click", async () => {
      await api("/api/auth/logout", { method: "POST", body: "{}" });
      loadDashboard();
    });

    // Server-side PayPal capture verification when returning from PayPal hosted approval
    const params = new URLSearchParams(window.location.search);
    if (params.get("paypal_return") === "1" && params.get("order_id")) {
      try {
        await api("/api/billing/paypal/capture", {
          method: "POST",
          body: JSON.stringify({ orderId: params.get("order_id") })
        });
        showAlert("portal-alert", "PayPal payment captured and subscription activated.", "success");
      } catch (err) {
        showAlert("portal-alert", err.message, "error");
      }
      window.history.replaceState({}, "", "/portal");
    }

    loadDashboard();
  }

  // --- Admin Console (/admin) ---
  async function initAdmin() {
    const content = document.getElementById("admin-content");
    const logoutBtn = document.getElementById("btn-logout");

    document.querySelectorAll("[data-admin-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-admin-tab]").forEach((b) => b.classList.toggle("is-active", b === btn));
        document.querySelectorAll("[id^='admin-tab-']").forEach((p) => {
          p.hidden = p.id !== `admin-tab-${btn.dataset.adminTab}`;
        });
      });
    });

    async function loadAdmin() {
      try {
        const data = await api("/api/admin/overview");
        content.hidden = false;
        logoutBtn.hidden = false;

        // Metrics Grid
        const m = data.metrics || {};
        const metricsGrid = document.getElementById("admin-metrics-grid");
        metricsGrid.textContent = "";
        const metricCards = [
          ["TOTAL CUSTOMERS", String(m.totalCustomers || 0), `Active Subs: ${m.activeSubscriptions || 0} · Churn: ${m.subscriptionChurn || 0}`],
          ["MRR / ARR (INR)", `${formatMoney(m.mrrInr || 0, "INR")} / mo`, `ARR: ${formatMoney(m.arrInr || 0, "INR")}`],
          ["TRANSACTIONS", `${m.successfulTransactions || 0} OK / ${m.failedTransactions || 0} Failed`, `Razorpay: ${m.razorpayTransactions || 0} · Stripe: ${m.stripeTransactions || 0}`]
        ];
        for (const [label, val, sub] of metricCards) {
          metricsGrid.appendChild(
            el("div", { class: "glass-panel" }, [
              el("div", { class: "eyebrow" }, [el("span", { text: label })]),
              el("h3", { class: "mt-1", text: val }),
              el("p", { class: "text-xs mt-1", text: sub })
            ])
          );
        }

        // Plans editor
        const plansList = document.getElementById("admin-plans-list");
        plansList.textContent = "";
        for (const p of data.plans) {
          const row = el("div", { class: "glass-panel" });
          row.appendChild(el("h3", { text: `${p.name} (${p.slug})` }));
          const grid = el("div", { class: "saas-form-grid mt-2" });
          const mInput = el("input", { type: "number", value: String(p.price_monthly_inr) });
          const aInput = el("input", { type: "number", value: String(p.price_annual_inr) });
          const qInput = el("input", { type: "number", value: String(p.api_limit_monthly) });
          const agInput = el("input", { type: "number", value: String(p.max_agents) });

          grid.appendChild(el("div", { class: "saas-field" }, [el("label", { text: "Monthly INR" }), mInput]));
          grid.appendChild(el("div", { class: "saas-field" }, [el("label", { text: "Annual INR" }), aInput]));
          grid.appendChild(el("div", { class: "saas-field" }, [el("label", { text: "Monthly API Limit" }), qInput]));
          grid.appendChild(el("div", { class: "saas-field" }, [el("label", { text: "Max Agents" }), agInput]));
          row.appendChild(grid);

          const saveBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm mt-2", text: "Save Plan" });
          saveBtn.addEventListener("click", async () => {
            try {
              await api(`/api/admin/plans/${p.id}`, {
                method: "PUT",
                body: JSON.stringify({
                  price_monthly_inr: Number(mInput.value),
                  price_annual_inr: Number(aInput.value),
                  api_limit_monthly: Number(qInput.value),
                  max_agents: Number(agInput.value)
                })
              });
              showAlert("admin-alert", `Updated ${p.name} plan.`, "success");
              loadAdmin();
            } catch (err) {
              showAlert("admin-alert", err.message, "error");
            }
          });
          row.appendChild(saveBtn);
          plansList.appendChild(row);
        }

        // Providers
        const provBody = document.getElementById("admin-providers-tbody");
        provBody.textContent = "";
        for (const pr of data.paymentProviders || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: pr.name }));
          tr.appendChild(el("td", { text: pr.is_enabled ? "Enabled" : "Disabled" }));
          tr.appendChild(el("td", { text: pr.account_verified ? "Verified" : "Unverified" }));
          tr.appendChild(el("td", { text: pr.mode }));
          tr.appendChild(el("td", { text: pr.supported_currencies_json }));
          const btn = el("button", {
            type: "button",
            class: "site-button site-button-outline site-button-sm",
            text: pr.is_enabled ? "Disable" : "Enable & Verify"
          });
          btn.addEventListener("click", async () => {
            await api(`/api/admin/providers/${pr.id}`, {
              method: "PUT",
              body: JSON.stringify({ is_enabled: !pr.is_enabled, account_verified: !pr.is_enabled ? true : Boolean(pr.account_verified) })
            });
            loadAdmin();
          });
          tr.appendChild(el("td", {}, [btn]));
          provBody.appendChild(tr);
        }

        // Currencies
        const curBody = document.getElementById("admin-currencies-tbody");
        curBody.textContent = "";
        for (const c of data.currencies || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: c.code }));
          tr.appendChild(el("td", { text: c.symbol }));
          tr.appendChild(el("td", { text: c.razorpay_supported ? "Yes" : "No" }));
          tr.appendChild(el("td", { text: c.stripe_supported ? "Yes" : "No" }));
          tr.appendChild(el("td", {}, [statusPill(c.is_active ? "active" : "suspended")]));
          const btn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: c.is_active ? "Disable" : "Enable" });
          btn.addEventListener("click", async () => {
            await api(`/api/admin/currencies/${c.code}`, { method: "PUT", body: JSON.stringify({ is_active: !c.is_active }) });
            loadAdmin();
          });
          tr.appendChild(el("td", {}, [btn]));
          curBody.appendChild(tr);
        }

        // Coupons
        const cpnBody = document.getElementById("admin-coupons-tbody");
        cpnBody.textContent = "";
        for (const c of data.coupons || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: c.code }));
          tr.appendChild(el("td", { text: c.discount_type }));
          tr.appendChild(el("td", { text: String(c.discount_value) }));
          tr.appendChild(el("td", { text: `${c.redemptions_count} / ${c.max_redemptions || "∞"}` }));
          const cStatus = c.campaign_status || (c.is_active ? "active" : "deactivated");
          tr.appendChild(el("td", {}, [statusPill(cStatus)]));
          const tdAct = el("td");
          for (const [label, nextSt] of [["Enable", "active"], ["Pause", "paused"], ["Deactivate", "deactivated"]]) {
            if (cStatus === nextSt) continue;
            const b = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: label });
            b.addEventListener("click", async () => {
              await api(`/api/admin/coupons/${c.id}/status`, { method: "POST", body: JSON.stringify({ status: nextSt }) });
              loadAdmin();
            });
            tdAct.appendChild(b);
          }
          tr.appendChild(tdAct);
          cpnBody.appendChild(tr);
        }

        // Customers
        const custBody = document.getElementById("admin-customers-tbody");
        custBody.textContent = "";
        for (const u of data.customers) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: u.email }));
          tr.appendChild(el("td", { text: u.name }));
          tr.appendChild(el("td", { text: u.role }));
          tr.appendChild(el("td", {}, [statusPill(u.status)]));
          tr.appendChild(el("td", { text: u.email_verified ? "Yes" : "No" }));
          const tdAct = el("td");
          if (u.role !== "admin") {
            const nextStatus = u.status === "active" ? "suspended" : "active";
            const btn = el("button", {
              type: "button",
              class: "site-button site-button-outline site-button-sm",
              text: u.status === "active" ? "Suspend" : "Activate"
            });
            btn.addEventListener("click", async () => {
              await api(`/api/admin/users/${u.id}/status`, { method: "POST", body: JSON.stringify({ status: nextStatus }) });
              loadAdmin();
            });
            tdAct.appendChild(btn);
          }
          tr.appendChild(tdAct);
          custBody.appendChild(tr);
        }

        // Subscriptions
        const subsBody = document.getElementById("admin-subs-tbody");
        subsBody.textContent = "";
        for (const s of data.subscriptions) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: s.user_email }));
          tr.appendChild(el("td", { text: s.plan_name }));
          tr.appendChild(el("td", { text: s.billing_cycle }));
          tr.appendChild(el("td", {}, [statusPill(s.status)]));
          tr.appendChild(el("td", { text: s.current_period_end ? s.current_period_end.slice(0, 10) : "—" }));
          subsBody.appendChild(tr);
        }

        // Transactions
        const payBody = document.getElementById("admin-payments-tbody");
        payBody.textContent = "";
        for (const t of data.transactions || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: t.id }));
          tr.appendChild(el("td", { text: t.user_email }));
          tr.appendChild(el("td", { text: String(t.provider).toUpperCase() }));
          tr.appendChild(el("td", { text: formatMinor(t.amount_minor, t.currency) }));
          tr.appendChild(el("td", {}, [statusPill(t.status)]));
          tr.appendChild(el("td", { text: t.verified_via_webhook ? "Yes" : "No" }));
          payBody.appendChild(tr);
        }

        // Refunds
        const refBody = document.getElementById("admin-refunds-tbody");
        refBody.textContent = "";
        for (const r of data.refunds || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: r.id }));
          tr.appendChild(el("td", { text: r.user_email }));
          tr.appendChild(el("td", { text: String(r.provider).toUpperCase() }));
          tr.appendChild(el("td", { text: formatMinor(r.amount_minor, r.currency) }));
          tr.appendChild(el("td", {}, [statusPill(r.status)]));
          tr.appendChild(el("td", { text: r.reason }));
          const tdAct = el("td");
          if (r.status === "requested") {
            const appBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Approve" });
            appBtn.addEventListener("click", async () => {
              await api(`/api/admin/refunds/${r.id}`, { method: "POST", body: JSON.stringify({ action: "approve" }) });
              loadAdmin();
            });
            tdAct.appendChild(appBtn);
          }
          tr.appendChild(tdAct);
          refBody.appendChild(tr);
        }

        // Webhooks
        const whBody = document.getElementById("admin-webhooks-tbody");
        whBody.textContent = "";
        for (const w of data.webhookEvents || []) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: w.provider }));
          tr.appendChild(el("td", { text: w.provider_event_id }));
          tr.appendChild(el("td", { text: w.event_type }));
          tr.appendChild(el("td", {}, [statusPill(w.status)]));
          tr.appendChild(el("td", { text: w.error_message || "—" }));
          tr.appendChild(el("td", { text: w.received_at.slice(0, 19).replace("T", " ") }));
          whBody.appendChild(tr);
        }

        // API Usage
        const usageBody = document.getElementById("admin-usage-tbody");
        usageBody.textContent = "";
        for (const k of data.apiUsage) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: k.user_email }));
          tr.appendChild(el("td", { text: k.name }));
          tr.appendChild(el("td", { text: k.key_prefix }));
          tr.appendChild(el("td", {}, [statusPill(k.status)]));
          tr.appendChild(el("td", { text: String(k.usage_count) }));
          const tdAct = el("td");
          if (k.status === "active") {
            const revBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Revoke" });
            revBtn.addEventListener("click", async () => {
              await api(`/api/admin/keys/${k.id}/revoke`, { method: "POST", body: JSON.stringify({ reason: "Revoked by admin" }) });
              loadAdmin();
            });
            tdAct.appendChild(revBtn);
          }
          tr.appendChild(tdAct);
          usageBody.appendChild(tr);
        }

        // Enterprise Leads
        const leadsBody = document.getElementById("admin-leads-tbody");
        leadsBody.textContent = "";
        for (const l of data.enterpriseLeads) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: l.company }));
          tr.appendChild(el("td", { text: `${l.name} (${l.email})` }));
          tr.appendChild(el("td", { text: l.inquiry_type }));
          tr.appendChild(el("td", { text: l.agent_scale || "—" }));
          tr.appendChild(el("td", { text: l.message.slice(0, 100) }));
          tr.appendChild(el("td", { text: l.created_at.slice(0, 10) }));
          leadsBody.appendChild(tr);
        }

        // Support
        const supBody = document.getElementById("admin-support-tbody");
        supBody.textContent = "";
        for (const s of data.supportRequests) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: s.user_email }));
          tr.appendChild(el("td", { text: s.subject }));
          tr.appendChild(el("td", { text: s.priority }));
          tr.appendChild(el("td", {}, [statusPill(s.status)]));
          const tdAct = el("td");
          const resolveBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Resolve" });
          resolveBtn.addEventListener("click", async () => {
            await api(`/api/admin/support/${s.id}`, {
              method: "PUT",
              body: JSON.stringify({ status: "resolved", admin_notes: "Resolved by DemoniX support" })
            });
            loadAdmin();
          });
          tdAct.appendChild(resolveBtn);
          tr.appendChild(tdAct);
          supBody.appendChild(tr);
        }

        // Audit Events
        const audBody = document.getElementById("admin-audit-tbody");
        audBody.textContent = "";
        for (const a of data.auditEvents) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: a.created_at.slice(0, 19).replace("T", " ") }));
          tr.appendChild(el("td", { text: a.actor_email || a.actor_user_id || "system" }));
          tr.appendChild(el("td", { text: a.action }));
          tr.appendChild(el("td", { text: `${a.target_type}:${a.target_id}` }));
          tr.appendChild(el("td", { text: a.ip_address || "—" }));
          audBody.appendChild(tr);
        }
      } catch (err) {
        content.hidden = true;
        showAlert("admin-alert", err.status === 401 || err.status === 403 ? "Admin authentication required. Sign in as an admin on /portal." : err.message, "error");
      }
    }

    const cpnForm = document.getElementById("form-admin-coupon");
    if (cpnForm) {
      cpnForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/api/admin/coupons", {
            method: "POST",
            body: JSON.stringify({
              code: document.getElementById("cpn-code").value,
              discount_type: document.getElementById("cpn-type").value,
              discount_value: Number(document.getElementById("cpn-val").value)
            })
          });
          cpnForm.reset();
          showAlert("admin-alert", "Coupon created.", "success");
          loadAdmin();
        } catch (err) {
          showAlert("admin-alert", err.message, "error");
        }
      });
    }

    const chgForm = document.getElementById("form-admin-changelog");
    if (chgForm) {
      chgForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/api/admin/changelog", {
            method: "POST",
            body: JSON.stringify({
              version: document.getElementById("chg-version").value,
              category: document.getElementById("chg-category").value,
              title: document.getElementById("chg-title").value,
              summary: document.getElementById("chg-summary").value,
              details: document.getElementById("chg-details").value
            })
          });
          chgForm.reset();
          showAlert("admin-alert", "Changelog announcement published.", "success");
          loadAdmin();
        } catch (err) {
          showAlert("admin-alert", err.message, "error");
        }
      });
    }

    logoutBtn.addEventListener("click", async () => {
      await api("/api/auth/logout", { method: "POST", body: "{}" });
      window.location.href = "/portal";
    });

    loadAdmin();
  }

  // --- Enterprise Page (/enterprise) ---
  function initEnterprise() {
    const form = document.getElementById("form-enterprise");
    if (!form) return;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/enterprise/leads", {
          method: "POST",
          body: JSON.stringify({
            name: document.getElementById("ent-name").value,
            email: document.getElementById("ent-email").value,
            company: document.getElementById("ent-company").value,
            role_title: document.getElementById("ent-role").value,
            inquiry_type: document.getElementById("ent-type").value,
            agent_scale: document.getElementById("ent-scale").value,
            deployment_req: document.getElementById("ent-deploy").value,
            integration_req: document.getElementById("ent-integ").value,
            message: document.getElementById("ent-message").value
          })
        });
        form.reset();
        showAlert("enterprise-alert", "Thank you. Your enterprise inquiry has been recorded for our engineering team.", "success");
      } catch (err) {
        showAlert("enterprise-alert", err.message, "error");
      }
    });
  }

  // --- Changelog Page (/changelog) ---
  async function initChangelog() {
    const list = document.getElementById("changelog-list");
    if (!list) return;

    function render(filter = "all") {
      list.textContent = "";
      const items = filter === "all" ? cachedChangelog : cachedChangelog.filter((c) => c.category === filter);
      for (const item of items) {
        const card = el("article", { class: "glass-panel" });
        const meta = el("div", { class: "chg-meta" }, [
          el("span", { class: "cyber-badge", text: item.version }),
          el("span", { class: "status-pill status-active", text: item.category }),
          el("span", { class: "text-xs text-subtle", text: item.published_at.slice(0, 10) })
        ]);
        card.appendChild(meta);
        card.appendChild(el("h3", { text: item.title }));
        card.appendChild(el("p", { class: "mt-1 text-sm", text: item.summary }));
        if (item.details) {
          card.appendChild(el("p", { class: "mt-1 text-sm text-subtle", text: item.details }));
        }
        list.appendChild(card);
      }
    }

    document.querySelectorAll("[data-chg-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-chg-filter]").forEach((b) => b.classList.toggle("is-active", b === btn));
        render(btn.dataset.chgFilter);
      });
    });

    const data = await api("/api/changelog");
    cachedChangelog = data.entries || [];
    render("all");
  }

  if (page === "archoncorex") {
    initSocPreview();
    initPricing();
  } else if (page === "pricing") {
    initPricing();
  } else if (page === "portal") {
    initPortal();
  } else if (page === "admin") {
    initAdmin();
  } else if (page === "enterprise") {
    initEnterprise();
  } else if (page === "changelog") {
    initChangelog();
  }
})();
