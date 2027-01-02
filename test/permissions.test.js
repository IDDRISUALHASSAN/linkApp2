const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PERMISSIONS,
  resolveAdminRole,
  resolvePermissions,
  hasPermission,
  requirePermission,
  legacyRoleToAdminRole,
} = require("../middleware/permission");

const makeRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(obj) {
    this.body = obj;
    return this;
  },
});

test("legacy admin role maps to super_admin", () => {
  assert.equal(legacyRoleToAdminRole("admin"), "super_admin");
  assert.equal(legacyRoleToAdminRole("moderator"), "moderator");
  assert.equal(legacyRoleToAdminRole("user"), null);
});

test("resolveAdminRole uses legacy role when adminRole absent", () => {
  assert.equal(resolveAdminRole({ role: "admin" }), "super_admin");
  assert.equal(resolveAdminRole({ role: "user", adminRole: null }), null);
  assert.equal(
    resolveAdminRole({ role: "user", adminRole: "support_admin" }),
    "support_admin",
  );
});

test("super_admin implicitly holds every permission", () => {
  const perms = resolvePermissions({ role: "admin" });
  assert.equal(perms.length, PERMISSIONS.length);
  assert.ok(hasPermission({ role: "admin" }, "admins.manage"));
  assert.ok(hasPermission({ role: "admin" }, "settings.manage"));
});

test("moderator default permissions exclude admin-only capabilities", () => {
  const u = { role: "moderator", adminRole: "moderator" };
  assert.ok(hasPermission(u, "reports.resolve"));
  assert.ok(hasPermission(u, "content.moderate"));
  assert.equal(hasPermission(u, "admins.manage"), false);
  assert.equal(hasPermission(u, "settings.manage"), false);
  assert.equal(hasPermission(u, "users.delete"), false);
});

test("support_admin is read-only by default", () => {
  const u = { role: "moderator", adminRole: "support_admin" };
  assert.ok(hasPermission(u, "users.view"));
  assert.equal(hasPermission(u, "users.suspend"), false);
  assert.equal(hasPermission(u, "reports.resolve"), false);
  assert.equal(hasPermission(u, "admins.manage"), false);
});

test("extra granular permissions extend the role defaults", () => {
  const u = { adminRole: "support_admin", adminPermissions: ["users.suspend"] };
  assert.ok(hasPermission(u, "users.suspend"));
  assert.equal(hasPermission(u, "users.ban"), false);
});

test("unknown custom permissions are ignored", () => {
  const u = {
    adminRole: "support_admin",
    adminPermissions: ["not_a_permission", "admins.manage"],
  };
  assert.equal(hasPermission(u, "not_a_permission"), false);
  assert.ok(hasPermission(u, "admins.manage"));
});

test("requirePermission blocks missing permission", () => {
  const res = makeRes();
  requirePermission("settings.manage")(
    {
      adminUser: { adminRole: "moderator" },
      adminPermissions: resolvePermissions({ adminRole: "moderator" }),
    },
    res,
    () => {
      throw new Error("should not call next");
    },
  );
  assert.equal(res.statusCode, 403);
});

test("requirePermission allows any-of list", () => {
  const res = makeRes();
  let called = false;
  requirePermission(["analytics.view", "settings.manage"])(
    {
      adminUser: { adminRole: "moderator" },
      adminPermissions: resolvePermissions({ adminRole: "moderator" }),
    },
    res,
    () => {
      called = true;
    },
  );
  assert.equal(called, true);
});

test("requirePermission rejects unauthenticated request", () => {
  const res = makeRes();
  requirePermission("users.view")({}, res, () => {
    throw new Error("should not call next");
  });
  assert.equal(res.statusCode, 401);
});
