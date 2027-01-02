// Platform-admin permission middleware.
//
// Distinct from group-level admin: group admins live in GroupMember documents
// and never satisfy anything in this file.
//
// Roles:
//   super_admin   — implicitly holds every permission
//   moderator     — default: reports + content moderation
//   support_admin — default: read-only user/account support
//
// Granular permissions (User.adminPermissions):
//   users.view users.suspend users.ban users.delete users.role
//   groups.view groups.suspend groups.delete
//   reports.view reports.assign reports.resolve
//   content.moderate content.view
//   settings.manage announcements.manage
//   admins.manage analytics.view audit_logs.view security.view
//   messages.investigate

const PERMISSIONS = [
  "users.view",
  "users.suspend",
  "users.ban",
  "users.delete",
  "users.role",
  "groups.view",
  "groups.suspend",
  "groups.delete",
  "reports.view",
  "reports.assign",
  "reports.resolve",
  "content.moderate",
  "content.view",
  "settings.manage",
  "announcements.manage",
  "admins.manage",
  "analytics.view",
  "audit_logs.view",
  "security.view",
  "messages.investigate",
];

const ROLE_DEFAULT_PERMISSIONS = {
  super_admin: PERMISSIONS,
  moderator: [
    "users.view",
    "users.suspend",
    "groups.view",
    "reports.view",
    "reports.assign",
    "reports.resolve",
    "content.view",
    "content.moderate",
    "messages.investigate",
    "analytics.view",
  ],
  support_admin: [
    "users.view",
    "groups.view",
    "reports.view",
    "content.view",
    "analytics.view",
  ],
};

// role ("admin" | "moderator") -> platform role mapping for backwards
// compatibility with accounts created before adminRole existed.
const legacyRoleToAdminRole = (role) =>
  role === "admin" ? "super_admin" : role === "moderator" ? "moderator" : null;

const isAdminRole = (user) => {
  if (!user) return false;
  if (user.adminRole) return true;
  return legacyRoleToAdminRole(user.role) !== null;
};

// Resolve the effective platform role for a user document (lean object).
const resolveAdminRole = (user) => {
  if (!user) return null;
  if (user.adminRole) return user.adminRole;
  return legacyRoleToAdminRole(user.role);
};

const resolvePermissions = (user) => {
  const adminRole = resolveAdminRole(user);
  if (!adminRole) return [];
  if (adminRole === "super_admin") return PERMISSIONS;
  const granted = new Set(ROLE_DEFAULT_PERMISSIONS[adminRole] || []);
  for (const p of user.adminPermissions || []) {
    if (PERMISSIONS.includes(p)) granted.add(p);
  }
  return [...granted];
};

const hasPermission = (user, permission) =>
  resolvePermissions(user).includes(permission);

// Express middleware factory. `permission` may be a string or array (any-of).
const requirePermission = (permission) => (req, res, next) => {
  const required = Array.isArray(permission) ? permission : [permission];
  if (!req.adminUser) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  const perms = req.adminPermissions || [];
  if (!required.some((p) => perms.includes(p))) {
    return res.status(403).json({
      success: false,
      message: "Missing permission",
      required,
    });
  }
  next();
};

module.exports = {
  PERMISSIONS,
  ROLE_DEFAULT_PERMISSIONS,
  isAdminRole,
  resolveAdminRole,
  resolvePermissions,
  hasPermission,
  requirePermission,
  legacyRoleToAdminRole,
};
