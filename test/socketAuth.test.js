const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const User = require("../model/user");
const socketAuth = require("../middleware/socketAuth");

const authenticate = (socket) =>
  new Promise((resolve) => socketAuth(socket, resolve));

test("socket authentication rejects missing tokens and stale sessions", async (t) => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = User.findById;
  const secret = "socket-auth-test-secret";
  const userId = "507f1f77bcf86cd799439011";
  let tokenVersion = 2;

  process.env.JWT_SECRET = secret;
  User.findById = (id) => ({
    select: () => ({
      lean: async () => ({
        _id: id,
        PhoneNumber: "+233241234567",
        tokenVersion,
      }),
    }),
  });

  t.after(() => {
    User.findById = originalFindById;
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
  });

  const missingTokenError = await authenticate({
    handshake: { auth: {} },
    data: {},
  });
  assert.equal(missingTokenError.message, "Unauthorized");

  const token = jwt.sign({ id: userId, tokenVersion: 2 }, secret);
  const socket = {
    handshake: { auth: { token } },
    data: {},
  };
  assert.equal(await authenticate(socket), undefined);
  assert.equal(socket.data.userId, userId);
  assert.equal(socket.data.phoneNumber, "+233241234567");

  tokenVersion = 3;
  const staleTokenError = await authenticate({
    handshake: { auth: { token } },
    data: {},
  });
  assert.equal(staleTokenError.message, "Unauthorized");
});
