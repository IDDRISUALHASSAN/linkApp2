const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const User = require("../model/user");
const authMiddleware = require("../middleware/auth");
const { createUserToken } = require("../services/authToken");

const SECRET = "http-auth-test-secret";

function makeReqRes(authorization) {
  const req = { headers: {} };
  if (authorization !== undefined) req.headers.authorization = authorization;
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  return { req, res };
}

function stubUser(tokenVersion = 2) {
  return (id) => ({
    select: () => ({
      lean: async () => ({
        _id: id,
        tokenVersion,
        role: "user",
        status: "active",
        suspendedUntil: null,
      }),
    }),
  });
}

test("current login token is accepted by video authentication", async (t) => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = User.findById;
  const userId = new mongoose.Types.ObjectId().toString();
  process.env.JWT_SECRET = SECRET;
  User.findById = stubUser(2);

  t.after(() => {
    User.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  const token = createUserToken({ _id: userId, tokenVersion: 2 });
  const { req, res } = makeReqRes(`Bearer ${token}`);
  let called = false;

  await authMiddleware(req, res, () => {
    called = true;
  });

  assert.equal(called, true);
  assert.equal(res.statusCode, 200);
  assert.equal(req.userId, userId);
  assert.equal(req.tokenVersion, 2);
});

test("stale token is the only version mismatch reported as session expired", async (t) => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = User.findById;
  const userId = new mongoose.Types.ObjectId().toString();
  process.env.JWT_SECRET = SECRET;
  User.findById = stubUser(3);

  t.after(() => {
    User.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  const token = createUserToken({ _id: userId, tokenVersion: 2 });
  const { req, res } = makeReqRes(`Bearer ${token}`);

  await authMiddleware(req, res, () => {});

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.message, "Session expired");
});

test("expired token is rejected as invalid, not session expired", async (t) => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = User.findById;
  const userId = new mongoose.Types.ObjectId().toString();
  process.env.JWT_SECRET = SECRET;
  User.findById = stubUser(2);

  t.after(() => {
    User.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  const token = jwt.sign({ id: userId, tokenVersion: 2 }, SECRET, { expiresIn: -1 });
  const { req, res } = makeReqRes(`Bearer ${token}`);

  await authMiddleware(req, res, () => {});

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.message, "Invalid token");
});

test("missing and malformed bearer headers are rejected before database lookup", async (t) => {
  const originalFindById = User.findById;
  let lookupCount = 0;
  User.findById = () => {
    lookupCount += 1;
    throw new Error("database lookup should not run");
  };

  t.after(() => {
    User.findById = originalFindById;
  });

  const missing = makeReqRes();
  await authMiddleware(missing.req, missing.res, () => {});
  assert.equal(missing.res.statusCode, 401);
  assert.equal(missing.res.body.message, "No token provided");

  const malformed = makeReqRes("Token not-a-bearer-token");
  await authMiddleware(malformed.req, malformed.res, () => {});
  assert.equal(malformed.res.statusCode, 401);
  assert.equal(malformed.res.body.message, "Invalid token");
  assert.equal(lookupCount, 0);
});

test("login token creation preserves the current numeric token version", () => {
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = SECRET;

  try {
    const token = createUserToken({ _id: "507f1f77bcf86cd799439011", tokenVersion: 7 });
    const decoded = jwt.verify(token, SECRET);
    assert.equal(decoded.id, "507f1f77bcf86cd799439011");
    assert.equal(decoded.tokenVersion, 7);
  } finally {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});
