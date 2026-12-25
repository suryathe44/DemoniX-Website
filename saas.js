"use strict";

(function () {
  const page = document.body.dataset.page || "";
  let billingCycle = "monthly";
  let selectedCurrency = "USD";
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
        if (plan.slug === "developer") {
          const trialBtn = el("button", {
            type: "button",
            class: "site-button site-button-accent",
            text: "Start 7-Day Free Trial (No Card)"
          });
          trialBtn.style.marginBottom = "10px";
          trialBtn.addEventListener("click", startFreeTrial);
          card.appendChild(trialBtn);
        }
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

  async function startFreeTrial() {
    if (page === "archoncorex") {
      window.location.href = "/pricing?trial=developer";
      return;
    }
    try {
      const me = await api("/api/auth/me");
      if (!me.user) {
        window.location.href = `/portal?next=${encodeURIComponent("/pricing?trial=developer")}`;
        return;
      }
      await api("/api/billing/start-trial", { method: "POST", body: JSON.stringify({}) });
      showAlert("pricing-alert", "7-day no-card Developer trial activated! Redirecting to Customer Portal...", "success");
      setTimeout(() => { window.location.href = "/portal"; }, 900);
    } catch (err) {
      showAlert("pricing-alert", err.message, "error");
    }
  }

  async function startCheckout(plan) {
    if (page === "archoncorex") {
      window.location.href = `/pricing?plan=${encodeURIComponent(plan.slug)}&cycle=${billingCycle}`;
      return;
    }
    const consentBox = document.getElementById("checkout-consent");
    if (consentBox && !consentBox.checked) {
      showAlert("pricing-alert", "Please acknowledge the Terms of Service and Refund Policy before continuing to checkout.", "error");
      consentBox.focus();
      consentBox.scrollIntoView({ behavior: "smooth", block: "center" });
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
      const delivSelect = document.getElementById("pricing-delivery");
      const deliveryModel = delivSelect ? delivSelect.value : "hosted_saas";
      const idempotencyKey = `chk_${me.user.id}_${plan.slug}_${billingCycle}_${selectedCurrency}_${provider || "auto"}_${deliveryModel}_${Date.now()}`;
      const res = await api("/api/billing/checkout", {
        method: "POST",
        body: JSON.stringify({
          planSlug: plan.slug,
          billingCycle,
          currency: selectedCurrency,
          provider,
          deliveryModel,
          couponCode,
          idempotencyKey
        })
      });
      const c = res.checkout;
      if (c.checkoutUrl) {
        window.location.href = c.checkoutUrl;
        return;
      }
      if (c.provider === "direct_upi") {
        const upiPanel = document.getElementById("direct-upi-panel");
        const upiSummary = document.getElementById("upi-summary");
        const upiQr = document.getElementById("upi-qr-img");
        const upiIdText = document.getElementById("upi-id-text");
        const upiLink = document.getElementById("upi-intent-link");
        const utrForm = document.getElementById("form-submit-utr");
        if (upiPanel && upiSummary && upiQr && upiIdText && upiLink && utrForm) {
          upiSummary.textContent = `Plan: ${c.planName} (${c.billingCycle}) · Pay ${formatMinor(c.totalMinor, c.currency)} · Order: ${c.orderId}`;
          upiQr.src = c.qrDataUrl;
          upiIdText.textContent = `UPI ID: ${c.upiId} (${c.payeeName})`;
          upiLink.href = c.upiUri;
          upiPanel.hidden = false;
          upiPanel.scrollIntoView({ behavior: "smooth" });
          utrForm.onsubmit = async (ev) => {
            ev.preventDefault();
            try {
              const utrRes = await api("/api/billing/upi/submit-utr", {
                method: "POST",
                body: JSON.stringify({
                  orderId: c.orderId,
                  utrNumber: document.getElementById("upi-utr-input").value
                })
              });
              showAlert("pricing-alert", `UTR ${utrRes.utrNumber} submitted! Admin will verify and activate your subscription shortly.`, "success");
              utrForm.reset();
            } catch (err) {
              showAlert("pricing-alert", err.message, "error");
            }
          };
        }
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
      selectedCurrency = curSelect.value || "USD";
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
      if (!previewPanel) return;
      const code = couponInput ? couponInput.value.trim().toUpperCase() : "";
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
        if (p.appliedCouponCode) {
          const remText = p.remainingRedemptions !== null ? ` · Availability: ${p.remainingRedemptions} of ${p.maxRedemptions} remaining` : "";
          previewPanel.textContent = `${p.appliedCouponCode} — ${p.discountPercent}% discount${p.autoApplied ? " automatically applied" : ""} (${samplePlan.name}) | Original: ${formatMinor(p.subtotalMinor, selectedCurrency)} | Discount (-${p.discountPercent}%): -${formatMinor(p.discountMinor, selectedCurrency)} | Final First-Period (incl. tax): ${formatMinor(p.totalMinor, selectedCurrency)} | Normal Renewal Price: ${formatMinor(p.renewalTotalMinor, selectedCurrency)}${remText}`;
          previewPanel.hidden = false;
        } else if (p.offerEnded) {
          previewPanel.textContent = "This launch offer has ended.";
          previewPanel.hidden = false;
        } else {
          previewPanel.hidden = true;
        }
      } catch (err) {
        previewPanel.textContent = err.message;
        previewPanel.hidden = false;
      }
    }

    if (couponInput) {
      couponInput.addEventListener("change", refreshPricePreview);
      couponInput.addEventListener("blur", refreshPricePreview);
    }

    document.querySelectorAll("[data-billing-cycle]").forEach((btn) => {
      btn.addEventListener("click", () => { setTimeout(refreshPricePreview, 0); });
    });
    if (curSelect) {
      curSelect.addEventListener("change", () => { setTimeout(refreshPricePreview, 0); });
    }

    try {
      const data = await api("/api/plans");
      cachedPlans = data.plans || [];
      const banner = document.getElementById("campaign-banner");
      if (banner && data.foundingCampaign) {
        const fc = data.foundingCampaign;
        if (fc.offerEnded || fc.remainingRedemptions <= 0) {
          banner.className = "alert-box";
          banner.textContent = "This launch offer has ended.";
          banner.hidden = false;
        } else if (fc.campaignStatus === "active") {
          banner.textContent = `${fc.code} — ${fc.discountPercent}% discount automatically applied! (${fc.remainingRedemptions} of ${fc.maxRedemptions} redemptions remaining across eligible plans; first billing period only; Enterprise requires manual approval.)`;
          banner.hidden = false;
        } else if (fc.campaignStatus === "paused") {
          banner.className = "alert-box";
          banner.textContent = `Founding Customer Campaign (${fc.code}) is currently paused.`;
          banner.hidden = false;
        }
      }
      renderPlans();
      await refreshPricePreview();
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

    const portalTabs = ["keys", "deployments", "licenses", "orgs", "telemetry", "billing", "subscription", "account", "security", "support"];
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
        const gwUrl = dash.archonGatewayUrl || "https://archoncorex.onrender.com";
        const gwEl = document.getElementById("quickstart-gateway-url");
        if (gwEl) gwEl.textContent = gwUrl;
        const socBtn = document.getElementById("btn-open-soc-dashboard");
        if (socBtn) socBtn.href = gwUrl;
        if (!sub || sub.status === "pending") {
          const pendingDodo = (dash.transactions || []).find((t) => t.provider === "dodo" && t.status === "created");
          if (pendingDodo && !window.__dodoAutoVerifiedOnce) {
            window.__dodoAutoVerifiedOnce = true;
            try {
              const v = await api("/api/billing/dodo/verify", {
                method: "POST",
                body: JSON.stringify({ orderId: pendingDodo.order_id })
              });
              if (v && v.activated) {
                showAlert("portal-alert", "Dodo payment verified! Your subscription is now active.", "success");
                return loadDashboard();
              }
            } catch {}
          }
        }
        activeSubId = sub ? sub.id : null;
        const cancelSubBtn = document.getElementById("btn-cancel-sub");
        if (sub) {
          document.getElementById("dash-plan-name").textContent = `${sub.plan_name} (${sub.billing_cycle})`;
          document.getElementById("dash-plan-status").textContent =
            `Status: ${sub.status} · Provider: ${String(sub.gateway || "").toUpperCase()}` +
            (sub.current_period_end ? ` · Ends ${sub.current_period_end.slice(0, 10)}` : "");
          if (sub.status === "pending" && String(sub.gateway || "").toLowerCase() === "dodo") {
            const verifyBtn = el("button", {
              type: "button",
              class: "site-button site-button-accent site-button-sm mt-1",
              text: "Verify Dodo Payment"
            });
            verifyBtn.addEventListener("click", async () => {
              try {
                const pendingDodo = (dash.transactions || []).find((t) => t.provider === "dodo");
                const v = await api("/api/billing/dodo/verify", {
                  method: "POST",
                  body: JSON.stringify({ orderId: pendingDodo ? pendingDodo.order_id : "" })
                });
                if (v && v.activated) {
                  showAlert("portal-alert", "Dodo payment verified! Subscription is now active.", "success");
                  loadDashboard();
                } else {
                  showAlert("portal-alert", `Dodo status is currently: ${(v && v.paymentStatus) || "pending"}. Please complete payment on Dodo or wait a moment.`, "info");
                }
              } catch (err) {
                showAlert("portal-alert", err.message, "error");
              }
            });
            document.getElementById("dash-plan-status").appendChild(document.createElement("br"));
            document.getElementById("dash-plan-status").appendChild(verifyBtn);
          }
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

        // Deployments & Hybrid Routing
        const depBody = document.getElementById("deployments-tbody");
        if (depBody) {
          depBody.textContent = "";
          for (const d of dash.deployments || []) {
            const tr = el("tr");
            tr.appendChild(el("td", { text: d.name }));
            tr.appendChild(el("td", { text: d.delivery_model }));
            tr.appendChild(el("td", { text: d.environment }));
            tr.appendChild(el("td", { text: d.version }));
            tr.appendChild(el("td", { text: d.data_routing_mode }));
            tr.appendChild(el("td", {}, [statusPill(d.status)]));
            const nextRoute = d.data_routing_mode === "local_only" ? "explicit_sync" : "local_only";
            const rBtn = el("button", {
              type: "button",
              class: "site-button site-button-outline site-button-sm",
              text: d.data_routing_mode === "local_only" ? "Allow Sync" : "Lock Local"
            });
            rBtn.addEventListener("click", async () => {
              try {
                await api(`/api/deployments/${d.id}/routing`, {
                  method: "PUT",
                  body: JSON.stringify({ dataRoutingMode: nextRoute, allowCloudRouting: nextRoute === "explicit_sync" })
                });
                loadDashboard();
              } catch (err) {
                showAlert("portal-alert", err.message, "error");
              }
            });
            tr.appendChild(el("td", {}, [rBtn]));
            depBody.appendChild(tr);
          }
        }

        // Signed Licences
        const licBody = document.getElementById("licenses-tbody");
        if (licBody) {
          licBody.textContent = "";
          for (const l of dash.licenses || []) {
            const tr = el("tr");
            tr.appendChild(el("td", { text: l.license_key_id }));
            tr.appendChild(el("td", { text: l.product_edition }));
            tr.appendChild(el("td", { text: l.delivery_model }));
            tr.appendChild(el("td", {}, [statusPill(l.status)]));
            tr.appendChild(el("td", { text: l.expires_at.slice(0, 10) }));
            tr.appendChild(el("td", {}, [el("a", { class: "site-button site-button-outline site-button-sm", href: `/api/licenses/${l.id}/download`, text: "Download .lic" })]));
            licBody.appendChild(tr);
          }
        }

        // Organization & Team
        const primaryOrg = (dash.organizations || [])[0] || null;
        const orgSum = document.getElementById("org-summary");
        const orgMemBody = document.getElementById("org-members-tbody");
        if (orgSum && orgMemBody) {
          if (primaryOrg) {
            orgSum.textContent = `Organization: ${primaryOrg.name} (${primaryOrg.id}) · Your role: ${primaryOrg.member_role}`;
            try {
              const orgDet = await api(`/api/orgs/${primaryOrg.id}`);
              orgMemBody.textContent = "";
              for (const m of orgDet.members || []) {
                const tr = el("tr");
                tr.appendChild(el("td", { text: m.name }));
                tr.appendChild(el("td", { text: m.email }));
                tr.appendChild(el("td", { text: m.role }));
                tr.appendChild(el("td", {}, [statusPill(m.status)]));
                orgMemBody.appendChild(tr);
              }
            } catch {}
          } else {
            orgSum.textContent = "No organization yet. Purchase a plan or create one to invite team members.";
            orgMemBody.textContent = "";
          }
        }

        // MFA Status
        const mfaText = document.getElementById("mfa-status-text");
        if (mfaText && dash.mfa) {
          mfaText.textContent = dash.mfa.enabled ? "TOTP MFA is ENABLED on your account." : "TOTP MFA is currently disabled.";
          const verifyForm = document.getElementById("form-mfa-verify");
          if (verifyForm) verifyForm.hidden = !dash.mfa.enabled;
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
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
      loadDashboard();
    });

    // Initialize Official Google Identity Services (Continue with Google)
    (async function initGoogleSignIn() {
      try {
        const cfg = await api("/api/auth/google/config");
        if (!cfg.enabled || !cfg.clientId) return;
        const section = document.getElementById("google-signin-section");
        const btnTarget = document.getElementById("google-signin-button");
        if (!section || !btnTarget) return;

        function mountGsi() {
          if (!window.google || !window.google.accounts || !window.google.accounts.id) {
            setTimeout(mountGsi, 250);
            return;
          }
          window.google.accounts.id.initialize({
            client_id: cfg.clientId,
            callback: async (response) => {
              try {
                const res = await api("/api/auth/google", {
                  method: "POST",
                  body: JSON.stringify({ credential: response.credential })
                });
                showAlert("portal-alert", res.linked ? "Google account linked and signed in." : "Signed in with Google.", "success");
                loadDashboard();
              } catch (err) {
                showAlert("portal-alert", err.message, "error");
              }
            }
          });
          window.google.accounts.id.renderButton(btnTarget, {
            theme: "filled_black",
            size: "large",
            text: "continue_with",
            shape: "pill",
            width: 320
          });
          section.hidden = false;
        }
        mountGsi();
      } catch {}
    })();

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
    } else if (params.get("dodo_return") === "1") {
      try {
        const res = await api("/api/billing/dodo/verify", {
          method: "POST",
          body: JSON.stringify({ orderId: params.get("order_id") || "" })
        });
        if (res && res.activated) {
          showAlert("portal-alert", "Dodo payment verified and subscription activated!", "success");
        } else {
          showAlert("portal-alert", "Dodo checkout submitted. Waiting for payment confirmation from Dodo.", "info");
        }
      } catch (err) {
        showAlert("portal-alert", err.message, "info");
      }
      window.history.replaceState({}, "", "/portal");
    }

    const regDepForm = document.getElementById("form-register-deployment");
    if (regDepForm) {
      regDepForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const dash = await api("/api/portal/dashboard");
          const org = (dash.organizations || [])[0];
          if (!org) throw new Error("No active organization found.");
          await api("/api/deployments", {
            method: "POST",
            body: JSON.stringify({
              organizationId: org.id,
              name: document.getElementById("dep-name").value,
              deliveryModel: document.getElementById("dep-model").value,
              environment: document.getElementById("dep-env").value
            })
          });
          regDepForm.reset();
          showAlert("portal-alert", "Deployment registered with local_only isolation.", "success");
          loadDashboard();
        } catch (err) {
          showAlert("portal-alert", err.message, "error");
        }
      });
    }

    const dlPkgBtn = document.getElementById("btn-download-pkg");
    if (dlPkgBtn) {
      dlPkgBtn.addEventListener("click", async () => {
        try {
          const res = await api("/api/downloads/request-token", { method: "POST", body: "{}" });
          window.location.href = res.downloadUrl;
        } catch (err) {
          showAlert("portal-alert", err.message, "error");
        }
      });
    }

    const qsTestBtn = document.getElementById("btn-quickstart-test");
    if (qsTestBtn) {
      qsTestBtn.addEventListener("click", async () => {
        const statusEl = document.getElementById("quickstart-status");
        if (statusEl) statusEl.textContent = "Checking ArchonCoreX gateway...";
        try {
          const keyInput = document.getElementById("telemetry-key");
          const headers = keyInput && keyInput.value ? { "X-Archon-Key": keyInput.value } : {};
          const res = await api("/api/archon/telemetry", { headers });
          if (statusEl) statusEl.textContent = res.connected ? "Connected to ArchonCoreX Gateway." : "Gateway not yet linked.";
        } catch (err) {
          if (statusEl) statusEl.textContent = `Gateway status: ${err.message}`;
        }
      });
    }

    const invForm = document.getElementById("form-invite-member");
    if (invForm) {
      invForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const dash = await api("/api/portal/dashboard");
          const org = (dash.organizations || [])[0];
          if (!org) throw new Error("No organization found.");
          const res = await api(`/api/orgs/${org.id}/invite`, {
            method: "POST",
            body: JSON.stringify({
              email: document.getElementById("inv-email").value,
              role: document.getElementById("inv-role").value
            })
          });
          const tokBox = document.getElementById("invite-token-box");
          if (tokBox && res.inviteToken) {
            tokBox.textContent = `Invitation token (share securely with teammate): ${res.inviteToken}`;
            tokBox.hidden = false;
          }
          invForm.reset();
          loadDashboard();
        } catch (err) {
          showAlert("portal-alert", err.message, "error");
        }
      });
    }

    const telForm = document.getElementById("form-telemetry");
    if (telForm) {
      telForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const out = document.getElementById("telemetry-output");
        try {
          const res = await api("/api/archon/telemetry", {
            headers: { "X-Archon-Key": document.getElementById("telemetry-key").value }
          });
          out.textContent = JSON.stringify(res, null, 2);
        } catch (err) {
          out.textContent = `Telemetry unavailable: ${err.message}`;
        }
      });
    }

    const mfaSetupBtn = document.getElementById("btn-mfa-setup");
    if (mfaSetupBtn) {
      mfaSetupBtn.addEventListener("click", async () => {
        try {
          const res = await api("/api/auth/mfa/setup", { method: "POST", body: "{}" });
          const box = document.getElementById("mfa-setup-box");
          box.textContent = `TOTP Secret: ${res.secret} | Recovery Codes: ${res.recoveryCodes.join(", ")}`;
          box.hidden = false;
          document.getElementById("form-mfa-confirm").hidden = false;
        } catch (err) {
          showAlert("portal-alert", err.message, "error");
        }
      });
    }

    const mfaConfirmForm = document.getElementById("form-mfa-confirm");
    if (mfaConfirmForm) {
      mfaConfirmForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/api/auth/mfa/confirm", {
            method: "POST",
            body: JSON.stringify({ code: document.getElementById("mfa-confirm-code").value })
          });
          mfaConfirmForm.hidden = true;
          showAlert("portal-alert", "TOTP MFA enabled on your account.", "success");
          loadDashboard();
        } catch (err) {
          showAlert("portal-alert", err.message, "error");
        }
      });
    }

    const mfaVerifyForm = document.getElementById("form-mfa-verify");
    if (mfaVerifyForm) {
      mfaVerifyForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/api/auth/mfa/verify", {
            method: "POST",
            body: JSON.stringify({ code: document.getElementById("mfa-verify-code").value })
          });
          mfaVerifyForm.reset();
          showAlert("portal-alert", "MFA verified for this session.", "success");
        } catch (err) {
          showAlert("portal-alert", err.message, "error");
        }
      });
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

        // Providers (show Dodo Payments only on screen)
        const provBody = document.getElementById("admin-providers-tbody");
        provBody.textContent = "";
        for (const pr of (data.paymentProviders || []).filter((p) => p.id === "dodo")) {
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

        // Coupon Redemptions
        const redBody = document.getElementById("admin-redemptions-tbody");
        if (redBody) {
          redBody.textContent = "";
          for (const cr of data.couponRedemptions || []) {
            const tr = el("tr");
            tr.appendChild(el("td", { text: cr.user_email }));
            tr.appendChild(el("td", { text: cr.coupon_code }));
            tr.appendChild(el("td", { text: cr.plan_slug }));
            tr.appendChild(el("td", { text: String(cr.provider).toUpperCase() }));
            tr.appendChild(el("td", { text: cr.provider_payment_id || cr.provider_order_id || cr.order_id || "—" }));
            tr.appendChild(el("td", {}, [statusPill(cr.status === "succeeded" ? "active" : cr.status === "released" ? "expired" : "open")]));
            redBody.appendChild(tr);
          }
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
          const actBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Activity" });
          actBtn.addEventListener("click", async () => {
            const act = await api(`/api/admin/customers/${u.id}/activity`);
            const box = document.getElementById("admin-activity-panel");
            if (box) {
              box.textContent = `Customer: ${act.user.email} | Orders: ${act.orders.length} | Subscriptions: ${act.subscriptions.length} | API Calls: ${act.apiCalls} | Recent Events: ${act.auditEvents.map((e) => e.action).slice(0, 5).join(", ") || "none"}`;
              box.hidden = false;
            }
          });
          tdAct.appendChild(actBtn);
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

        // Pending Direct UPI Orders
        const upiBody = document.getElementById("admin-upi-tbody");
        if (upiBody) {
          upiBody.textContent = "";
          for (const uo of data.pendingUpiOrders || []) {
            const tr = el("tr");
            tr.appendChild(el("td", { text: uo.id }));
            tr.appendChild(el("td", { text: uo.user_email }));
            tr.appendChild(el("td", { text: uo.plan_name }));
            tr.appendChild(el("td", { text: formatMinor(uo.total_minor, uo.currency) }));
            tr.appendChild(el("td", { text: uo.utr_number || "Awaiting UTR" }));
            tr.appendChild(el("td", {}, [statusPill(uo.status)]));
            const tdAct = el("td");
            const appBtn = el("button", { type: "button", class: "site-button site-button-accent site-button-sm", text: "Approve" });
            appBtn.addEventListener("click", async () => {
              await api(`/api/admin/upi/${uo.id}/verify`, { method: "POST", body: JSON.stringify({ action: "approve" }) });
              showAlert("admin-alert", `Approved Direct UPI order ${uo.id}.`, "success");
              loadAdmin();
            });
            const rejBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Reject" });
            rejBtn.addEventListener("click", async () => {
              await api(`/api/admin/upi/${uo.id}/verify`, { method: "POST", body: JSON.stringify({ action: "reject" }) });
              showAlert("admin-alert", `Rejected Direct UPI order ${uo.id}.`, "info");
              loadAdmin();
            });
            tdAct.appendChild(appBtn);
            tdAct.appendChild(rejBtn);
            tr.appendChild(tdAct);
            upiBody.appendChild(tr);
          }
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
          const tdSubAct = el("td");
          const nextSubSt = s.status === "active" ? "suspended" : "active";
          const stBtn = el("button", {
            type: "button",
            class: "site-button site-button-outline site-button-sm",
            text: s.status === "active" ? "Suspend" : "Activate"
          });
          stBtn.addEventListener("click", async () => {
            await api(`/api/admin/subscriptions/${s.id}/status`, { method: "POST", body: JSON.stringify({ status: nextSubSt }) });
            loadAdmin();
          });
          tdSubAct.appendChild(stBtn);
          tr.appendChild(tdSubAct);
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
          const tdDisc = el("td");
          if (l.discount_approved) {
            tdDisc.appendChild(statusPill("active"));
          } else {
            const appDiscBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Approve 75%" });
            appDiscBtn.addEventListener("click", async () => {
              await api(`/api/admin/enterprise/${l.id}/approve-discount`, { method: "POST", body: "{}" });
              showAlert("admin-alert", `Approved Enterprise discount for ${l.company}.`, "success");
              loadAdmin();
            });
            tdDisc.appendChild(appDiscBtn);
          }
          tr.appendChild(tdDisc);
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

        // Provisioning Jobs
        const provJobsBody = document.getElementById("admin-prov-tbody");
        if (provJobsBody) {
          provJobsBody.textContent = "";
          for (const j of data.provisioningJobs || []) {
            const tr = el("tr");
            tr.appendChild(el("td", { text: j.id }));
            tr.appendChild(el("td", { text: j.order_id }));
            tr.appendChild(el("td", { text: j.delivery_model }));
            tr.appendChild(el("td", {}, [statusPill(j.status === "completed" ? "active" : j.status === "failed" ? "failed" : "open")]));
            tr.appendChild(el("td", { text: String(j.attempts) }));
            tr.appendChild(el("td", { text: j.last_error || "—" }));
            const tdAct = el("td");
            if (j.status === "failed") {
              const rBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Retry" });
              rBtn.addEventListener("click", async () => {
                await api(`/api/admin/provisioning/${j.order_id}/retry`, { method: "POST", body: "{}" });
                loadAdmin();
              });
              tdAct.appendChild(rBtn);
            }
            tr.appendChild(tdAct);
            provJobsBody.appendChild(tr);
          }
        }

        // Admin Licences
        const admLicBody = document.getElementById("admin-licenses-tbody");
        if (admLicBody) {
          admLicBody.textContent = "";
          for (const l of data.licenses || []) {
            const tr = el("tr");
            tr.appendChild(el("td", { text: l.license_key_id }));
            tr.appendChild(el("td", { text: l.product_edition }));
            tr.appendChild(el("td", { text: l.delivery_model }));
            tr.appendChild(el("td", {}, [statusPill(l.status)]));
            tr.appendChild(el("td", { text: l.expires_at.slice(0, 10) }));
            const tdAct = el("td");
            if (l.status !== "revoked") {
              const revBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Revoke" });
              revBtn.addEventListener("click", async () => {
                await api(`/api/admin/licenses/${l.id}/revoke`, { method: "POST", body: JSON.stringify({ reason: "Revoked by admin" }) });
                loadAdmin();
              });
              tdAct.appendChild(revBtn);
            }
            tr.appendChild(tdAct);
            admLicBody.appendChild(tr);
          }
        }

        // Admin Email Deliveries
        const emlBody = document.getElementById("admin-emails-tbody");
        if (emlBody) {
          emlBody.textContent = "";
          for (const em of data.emailDeliveries || []) {
            const tr = el("tr");
            tr.appendChild(el("td", { text: em.to_email }));
            tr.appendChild(el("td", { text: em.template_key }));
            tr.appendChild(el("td", { text: em.subject }));
            tr.appendChild(el("td", {}, [statusPill(em.status === "failed" ? "failed" : "active")]));
            tr.appendChild(el("td", { text: em.created_at.slice(0, 19).replace("T", " ") }));
            emlBody.appendChild(tr);
          }
        }
      } catch (err) {
        content.hidden = true;
        if (err.message && err.message.includes("MFA")) {
          const mfaPanel = document.getElementById("admin-mfa-panel");
          if (mfaPanel) mfaPanel.hidden = false;
        }
        showAlert("admin-alert", err.status === 401 || err.status === 403 ? err.message : err.message, "error");
      }
    }

    const admMfaForm = document.getElementById("form-admin-mfa");
    if (admMfaForm) {
      admMfaForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/api/auth/mfa/verify", {
            method: "POST",
            body: JSON.stringify({ code: document.getElementById("admin-mfa-code").value })
          });
          admMfaForm.closest(".glass-panel").hidden = true;
          loadAdmin();
        } catch (err) {
          showAlert("admin-alert", err.message, "error");
        }
      });
    }

    const admLicForm = document.getElementById("form-admin-license");
    if (admLicForm) {
      admLicForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/api/admin/licenses/issue", {
            method: "POST",
            body: JSON.stringify({
              email: document.getElementById("lic-email").value,
              planSlug: document.getElementById("lic-plan").value,
              deliveryModel: document.getElementById("lic-model").value
            })
          });
          admLicForm.reset();
          showAlert("admin-alert", "Signed licence issued.", "success");
          loadAdmin();
        } catch (err) {
          showAlert("admin-alert", err.message, "error");
        }
      });
    }

    const admRelForm = document.getElementById("form-admin-release");
    if (admRelForm) {
      admRelForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/api/admin/releases", {
            method: "POST",
            body: JSON.stringify({
              version: document.getElementById("rel-version").value,
              channel: document.getElementById("rel-channel").value,
              docker_image: document.getElementById("rel-image").value,
              release_notes: document.getElementById("rel-notes").value
            })
          });
          admRelForm.reset();
          showAlert("admin-alert", "Release published.", "success");
          loadAdmin();
        } catch (err) {
          showAlert("admin-alert", err.message, "error");
        }
      });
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
