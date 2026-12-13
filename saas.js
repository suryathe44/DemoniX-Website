"use strict";

(function () {
  const page = document.body.dataset.page || "";
  let billingCycle = "monthly";
  let cachedPlans = [];
  let cachedChangelog = [];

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

  function formatInr(amount) {
    return "₹" + Number(amount || 0).toLocaleString("en-IN");
  }

  function statusPill(status) {
    return el("span", { class: `status-pill status-${status}`, text: String(status).replace(/_/g, " ") });
  }

  // --- Pricing Renderer (shared by /archoncorex and /pricing) ---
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
        const price = billingCycle === "annual" ? plan.price_annual_inr : plan.price_monthly_inr;
        amountBox.textContent = formatInr(price) + " ";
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
        const link = el("a", { class: "site-button site-button-outline", href: "/enterprise", text: "Contact Sales" });
        card.appendChild(link);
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
      const res = await api("/api/billing/checkout", {
        method: "POST",
        body: JSON.stringify({ planSlug: plan.slug, billingCycle })
      });
      const c = res.checkout;
      const panel = document.getElementById("checkout-sandbox-panel");
      const summary = document.getElementById("checkout-summary");
      if (panel && summary) {
        summary.textContent = `Plan: ${c.planName} (${c.billingCycle}) · Amount: ${formatInr(c.amountInr)} · Order ID: ${c.orderId} · Mode: ${c.mode}`;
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

    const cancelBtn = document.getElementById("btn-cancel-checkout");
    if (cancelBtn) {
      cancelBtn.addEventListener("click", () => {
        const panel = document.getElementById("checkout-sandbox-panel");
        if (panel) panel.hidden = true;
      });
    }

    try {
      const data = await api("/api/plans");
      cachedPlans = data.plans || [];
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

    document.querySelectorAll("[data-portal-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-portal-tab]").forEach((b) => b.classList.toggle("is-active", b === btn));
        const t = btn.dataset.portalTab;
        document.getElementById("tab-keys").hidden = t !== "keys";
        document.getElementById("tab-billing").hidden = t !== "billing";
        document.getElementById("tab-support").hidden = t !== "support";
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
        document.getElementById("dash-user-email").textContent = dash.user.email;
        document.getElementById("dash-user-verified").textContent = dash.user.email_verified ? "Email verified ✓" : "Email pending verification";

        const sub = dash.subscription;
        const cancelSubBtn = document.getElementById("btn-cancel-sub");
        if (sub) {
          document.getElementById("dash-plan-name").textContent = `${sub.plan_name} (${sub.billing_cycle})`;
          document.getElementById("dash-plan-status").textContent = `Status: ${sub.status}` + (sub.current_period_end ? ` · Renews/Ends ${sub.current_period_end.slice(0, 10)}` : "");
          cancelSubBtn.hidden = sub.status !== "active";
          cancelSubBtn.onclick = async () => {
            try {
              await api("/api/billing/cancel", { method: "POST", body: JSON.stringify({ subscriptionId: sub.id }) });
              showAlert("portal-alert", "Subscription canceled.", "success");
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

        // Render API keys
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
            rotBtn.style.marginRight = "6px";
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

        // Render Invoices
        const invBody = document.getElementById("invoices-tbody");
        invBody.textContent = "";
        for (const inv of dash.invoices) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: inv.invoice_number }));
          tr.appendChild(el("td", { text: formatInr(inv.amount_inr) }));
          tr.appendChild(el("td", {}, [statusPill(inv.status)]));
          tr.appendChild(el("td", { text: `${inv.billing_period_start.slice(0, 10)} → ${inv.billing_period_end.slice(0, 10)}` }));
          tr.appendChild(el("td", { text: inv.issued_at.slice(0, 10) }));
          invBody.appendChild(tr);
        }

        // Render Payments
        const payBody = document.getElementById("payments-tbody");
        payBody.textContent = "";
        for (const p of dash.payments) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: p.gateway_order_id }));
          tr.appendChild(el("td", { text: p.plan_name }));
          tr.appendChild(el("td", { text: formatInr(p.amount_inr) }));
          tr.appendChild(el("td", {}, [statusPill(p.status)]));
          tr.appendChild(el("td", { text: p.refund_status }));
          tr.appendChild(el("td", { text: p.created_at.slice(0, 10) }));
          payBody.appendChild(tr);
        }

        // Render Support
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

          const saveBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Save Plan" });
          saveBtn.style.marginTop = "12px";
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

        // Payments
        const payBody = document.getElementById("admin-payments-tbody");
        payBody.textContent = "";
        for (const p of data.payments) {
          const tr = el("tr");
          tr.appendChild(el("td", { text: p.gateway_order_id }));
          tr.appendChild(el("td", { text: p.user_email }));
          tr.appendChild(el("td", { text: formatInr(p.amount_inr) }));
          tr.appendChild(el("td", {}, [statusPill(p.status)]));
          tr.appendChild(el("td", { text: p.verified_via_webhook ? "Yes" : "No" }));
          tr.appendChild(el("td", { text: p.refund_status }));
          const tdAct = el("td");
          if (p.status === "captured") {
            const refBtn = el("button", { type: "button", class: "site-button site-button-outline site-button-sm", text: "Mark Refunded" });
            refBtn.addEventListener("click", async () => {
              await api(`/api/admin/payments/${p.id}/refund`, { method: "POST", body: "{}" });
              loadAdmin();
            });
            tdAct.appendChild(refBtn);
          }
          tr.appendChild(tdAct);
          payBody.appendChild(tr);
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
