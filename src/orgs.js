"use strict";

const { cleanString, generateId, generateToken, isValidEmail, nowIso, sha256 } = require("./security");
const { recordAudit } = require("./db");

const VALID_ROLES = ["Owner", "Administrator", "Developer", "Security Analyst", "Viewer"];

function slugifyOrg(name) {
  const base = String(name || "org")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "org";
  return `${base}-${generateId("").slice(1, 7)}`;
}

function createOrganization(db, user, { name, billingEmail, country }, ipAddress = "") {
  const cleanName = cleanString(name, 120);
  if (cleanName.length < 2) {
    return { error: "Organization name must be at least 2 characters.", status: 400 };
  }
  const orgId = generateId("org");
  const slug = slugifyOrg(cleanName);
  const ts = nowIso();

  db.exec("BEGIN IMMEDIATE;");
  try {
    db.prepare(`
      INSERT INTO organizations (id, name, slug, owner_user_id, billing_email, country, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orgId,
      cleanName,
      slug,
      user.id,
      cleanString(billingEmail, 254) || user.email,
      cleanString(country, 8).toUpperCase() || user.country || "IN",
      ts,
      ts
    );

    db.prepare(`
      INSERT INTO organization_members (id, organization_id, user_id, role, status, created_at)
      VALUES (?, ?, ?, 'Owner', 'active', ?)
    `).run(generateId("mem"), orgId, user.id, ts);

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "organization.created",
    targetType: "organization",
    targetId: orgId,
    metadata: { name: cleanName, slug },
    ipAddress
  });

  return { status: 201, organization: db.prepare("SELECT * FROM organizations WHERE id = ?").get(orgId) };
}

function ensureUserOrganization(db, user) {
  const existing = db.prepare(`
    SELECT o.*, m.role AS member_role
    FROM organizations o
    JOIN organization_members m ON m.organization_id = o.id
    WHERE m.user_id = ? AND m.status = 'active'
    ORDER BY CASE m.role WHEN 'Owner' THEN 0 ELSE 1 END, o.created_at ASC
    LIMIT 1
  `).get(user.id);
  if (existing) return existing;

  const res = createOrganization(db, user, {
    name: user.company || `${user.name}'s Organization`,
    billingEmail: user.email,
    country: user.country || "IN"
  });
  return { ...res.organization, member_role: "Owner" };
}

function getUserOrganizations(db, userId) {
  return db.prepare(`
    SELECT o.*, m.role AS member_role
    FROM organizations o
    JOIN organization_members m ON m.organization_id = o.id
    WHERE m.user_id = ? AND m.status = 'active'
    ORDER BY o.created_at ASC
  `).all(userId);
}

function getOrgMembership(db, organizationId, userId) {
  return db.prepare(`
    SELECT * FROM organization_members
    WHERE organization_id = ? AND user_id = ? AND status = 'active'
  `).get(organizationId, userId);
}

function getOrganizationDetails(db, user, organizationId) {
  const member = getOrgMembership(db, organizationId, user.id);
  if (!member && user.role !== "admin") {
    return { error: "Organization access denied.", status: 403 };
  }
  const org = db.prepare("SELECT * FROM organizations WHERE id = ?").get(organizationId);
  if (!org) return { error: "Organization not found.", status: 404 };

  const members = db.prepare(`
    SELECT m.id, m.user_id, m.role, m.status, m.created_at, u.email, u.name
    FROM organization_members m
    JOIN users u ON u.id = m.user_id
    WHERE m.organization_id = ?
    ORDER BY m.created_at ASC
  `).all(organizationId);

  const invitations = db.prepare(`
    SELECT id, email, role, status, expires_at, created_at
    FROM team_invitations
    WHERE organization_id = ?
    ORDER BY created_at DESC
  `).all(organizationId);

  return { status: 200, organization: org, role: member ? member.role : "Admin", members, invitations };
}

function inviteTeamMember(db, user, organizationId, { email, role = "Developer" }, ipAddress = "") {
  const actor = getOrgMembership(db, organizationId, user.id);
  if (!actor || !["Owner", "Administrator"].includes(actor.role)) {
    return { error: "Only Organization Owners or Administrators can invite team members.", status: 403 };
  }
  if (!VALID_ROLES.includes(role) || role === "Owner") {
    return { error: "Invalid team role. Allowed: Administrator, Developer, Security Analyst, Viewer.", status: 400 };
  }
  const cleanEmail = cleanString(email, 254).toLowerCase();
  if (!isValidEmail(cleanEmail)) {
    return { error: "Please enter a valid email address.", status: 400 };
  }

  // Enforce plan user limit if org has an active entitlement
  const org = db.prepare("SELECT * FROM organizations WHERE id = ?").get(organizationId);
  const ent = org ? db.prepare("SELECT max_users FROM entitlements WHERE user_id = ?").get(org.owner_user_id) : null;
  if (ent && ent.max_users > 0) {
    const memberCount = db.prepare("SELECT COUNT(*) AS count FROM organization_members WHERE organization_id = ? AND status = 'active'").get(organizationId).count;
    if (memberCount >= ent.max_users) {
      return { error: `Organization member limit (${ent.max_users}) reached for your current plan.`, status: 403 };
    }
  }

  const rawToken = generateToken(24);
  const id = generateId("invt");
  const expiresAt = new Date(Date.now() + 7 * 86400_000).toISOString();
  db.prepare(`
    INSERT INTO team_invitations (id, organization_id, email, role, token_hash, invited_by, status, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(id, organizationId, cleanEmail, role, sha256(rawToken), user.id, expiresAt, nowIso());

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "organization.member_invited",
    targetType: "organization",
    targetId: organizationId,
    metadata: { email: cleanEmail, role },
    ipAddress
  });

  return {
    status: 201,
    invitation: db.prepare("SELECT id, organization_id, email, role, status, expires_at, created_at FROM team_invitations WHERE id = ?").get(id),
    inviteToken: rawToken
  };
}

function acceptTeamInvitation(db, user, token, ipAddress = "") {
  const cleanTok = cleanString(token, 200);
  if (!cleanTok) return { error: "Invitation token is required.", status: 400 };
  const inv = db.prepare("SELECT * FROM team_invitations WHERE token_hash = ?").get(sha256(cleanTok));
  if (!inv || inv.status !== "pending") {
    return { error: "Invitation is invalid or no longer pending.", status: 400 };
  }
  if (new Date(inv.expires_at).getTime() <= Date.now()) {
    db.prepare("UPDATE team_invitations SET status = 'expired' WHERE id = ?").run(inv.id);
    return { error: "Invitation has expired.", status: 400 };
  }
  if (inv.email !== user.email.toLowerCase()) {
    return { error: "This invitation was issued to a different email address.", status: 403 };
  }

  const ts = nowIso();
  db.exec("BEGIN IMMEDIATE;");
  try {
    const existing = db.prepare("SELECT id FROM organization_members WHERE organization_id = ? AND user_id = ?")
      .get(inv.organization_id, user.id);
    if (existing) {
      db.prepare("UPDATE organization_members SET role = ?, status = 'active' WHERE id = ?").run(inv.role, existing.id);
    } else {
      db.prepare(`
        INSERT INTO organization_members (id, organization_id, user_id, role, status, created_at)
        VALUES (?, ?, ?, ?, 'active', ?)
      `).run(generateId("mem"), inv.organization_id, user.id, inv.role, ts);
    }
    db.prepare("UPDATE team_invitations SET status = 'accepted' WHERE id = ?").run(inv.id);
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "organization.invitation_accepted",
    targetType: "organization",
    targetId: inv.organization_id,
    metadata: { role: inv.role },
    ipAddress
  });

  return { status: 200, accepted: true, organizationId: inv.organization_id, role: inv.role };
}

function updateMemberRole(db, user, organizationId, targetUserId, newRole, ipAddress = "") {
  const actor = getOrgMembership(db, organizationId, user.id);
  if (!actor || !["Owner", "Administrator"].includes(actor.role)) {
    return { error: "Only Owners or Administrators can update roles.", status: 403 };
  }
  if (!VALID_ROLES.includes(newRole) || newRole === "Owner") {
    return { error: "Invalid role.", status: 400 };
  }
  const target = getOrgMembership(db, organizationId, targetUserId);
  if (!target) return { error: "Member not found.", status: 404 };
  if (target.role === "Owner") return { error: "Cannot demote organization Owner.", status: 400 };

  db.prepare("UPDATE organization_members SET role = ? WHERE id = ?").run(newRole, target.id);
  recordAudit(db, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: "organization.member_role_updated",
    targetType: "organization",
    targetId: organizationId,
    metadata: { target_user_id: targetUserId, role: newRole },
    ipAddress
  });
  return { status: 200, updated: true, role: newRole };
}

module.exports = {
  VALID_ROLES,
  createOrganization,
  ensureUserOrganization,
  getUserOrganizations,
  getOrgMembership,
  getOrganizationDetails,
  inviteTeamMember,
  acceptTeamInvitation,
  updateMemberRole
};
