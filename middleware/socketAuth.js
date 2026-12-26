const jwt = require("jsonwebtoken");
const User = require("../model/user");
const { normalizePhoneNumber } = require("../services/mnotifyOtp");

const socketAuth = async (socket, next) => {
  const token = socket.handshake.auth?.token;
  if (typeof token !== "string" || !token) {
    return next(new Error("Unauthorized"));
  }

  if (!process.env.JWT_SECRET) {
    console.error("Socket authentication failed: JWT_SECRET is not configured");
    return next(new Error("Authentication unavailable"));
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return next(new Error("Unauthorized"));
  }

  if (!decoded || typeof decoded !== "object" || typeof decoded.id !== "string") {
    return next(new Error("Unauthorized"));
  }

  try {
    const user = await User.findById(decoded.id)
      .select("PhoneNumber tokenVersion status suspendedUntil")
      .lean();
    const tokenVersion =
      typeof decoded.tokenVersion === "number" ? decoded.tokenVersion : 0;
    const phoneNumber = user && normalizePhoneNumber(user.PhoneNumber);

    const suspended =
      user?.status === "suspended" &&
      user.suspendedUntil &&
      new Date() < user.suspendedUntil;

    if (
      !user ||
      (user.tokenVersion || 0) !== tokenVersion ||
      !phoneNumber ||
      user.status === "banned" ||
      suspended
    ) {
      return next(new Error("Unauthorized"));
    }

    socket.data.userId = String(user._id);
    socket.data.phoneNumber = phoneNumber;
    return next();
  } catch (error) {
    console.error("Socket authentication lookup failed:", error);
    return next(new Error("Authentication unavailable"));
  }
};

module.exports = socketAuth;
