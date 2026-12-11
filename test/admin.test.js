const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const User = require("../model/user");
const AuditLog = require("../model/auditLog");
const authMiddleware = require("../middleware/auth");
const { requireRole } = authMiddleware;

const SECRET = "admin-test-secret";

function makeReqRes(overrides = {}) {
  const req = {
    headers: { authorization: "Bearer " + (overrides.token || "") },
    params: overrides.params || {},
    body: overrides.body || {},
    query: overrides.query || {},
    ip: "127.0.0.1",
    ...overrides,
  };
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return { req, res };
}

test("authMiddleware rejects suspended user", async (t) => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = User.findById;
  process.env.JWT_SECRET = SECRET;
  const userId = new mongoose.Types.ObjectId().toString();
  User.findById = (id) => ({
    select: () => ({
      lean: async () => ({
        _id: id,
        tokenVersion: 0,
        role: "user",
        status: "suspended",
        suspendedUntil: new Date(Date.now() + 86400000),
        statusReason: "spam",
      }),
    }),
  });
  t.after(() => {
    User.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });
  const token = jwt.sign({ id: userId, tokenVersion: 0 }, SECRET);
  const { req, res } = makeReqRes({ token });
  await authMiddleware(req, res, () => {});
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.message, "Account suspended");
});

test("authMiddleware rejects banned user", async (t) => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = User.findById;
  process.env.JWT_SECRET = SECRET;
  const userId = new mongoose.Types.ObjectId().toString();
  User.findById = (id) => ({
    select: () => ({
      lean: async () => ({
        _id: id,
        tokenVersion: 0,
        role: "user",
        status: "banned",
        statusReason: "abuse",
      }),
    }),
  });
  t.after(() => {
    User.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });
  const token = jwt.sign({ id: userId, tokenVersion: 0 }, SECRET);
  const { req, res } = makeReqRes({ token });
  await authMiddleware(req, res, () => {});
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.message, "Account banned");
});

test("requireRole rejects non-admin", () => {
  const { req, res } = makeReqRes();
  req.userRole = "user";
  requireRole("admin")(req, res, () => {});
  assert.equal(res.statusCode, 403);
});

test("requireRole allows admin", () => {
  const { req, res } = makeReqRes();
  req.userRole = "admin";
  let called = false;
  requireRole("admin")(req, res, () => { called = true; });
  assert.equal(called, true);
});

test("requireRole allows moderator for moderator routes", () => {
  const { req, res } = makeReqRes();
  req.userRole = "moderator";
  let called = false;
  requireRole("admin", "moderator")(req, res, () => { called = true; });
  assert.equal(called, true);
});