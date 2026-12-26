const jwt = require("jsonwebtoken");

const getBearerToken = (authorization) => {
  if (typeof authorization !== "string" || !authorization.trim()) {
    return { token: null, error: "missing" };
  }

  const parts = authorization.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer" || !parts[1]) {
    return { token: null, error: "malformed" };
  }

  return { token: parts[1], error: null };
};

const verifyBearerToken = (authorization) => {
  const parsed = getBearerToken(authorization);
  if (parsed.error) return { decoded: null, error: parsed.error };

  if (!process.env.JWT_SECRET) {
    return { decoded: null, error: "unavailable" };
  }

  try {
    const decoded = jwt.verify(parsed.token, process.env.JWT_SECRET);
    if (!decoded || typeof decoded !== "object" || typeof decoded.id !== "string") {
      return { decoded: null, error: "invalid" };
    }
    return { decoded, error: null };
  } catch {
    return { decoded: null, error: "invalid" };
  }
};

const createUserToken = (user) =>
  jwt.sign(
    {
      id: String(user._id),
      tokenVersion: Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0,
    },
    process.env.JWT_SECRET,
    { expiresIn: "7d" },
  );

module.exports = {
  createUserToken,
  getBearerToken,
  verifyBearerToken,
};
