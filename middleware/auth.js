const jwt = require("jsonwebtoken");
const User = require("../model/user");

const authMiddleware = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader)
      return res
        .status(401)
        .json({ success: false, message: "No token provided" });
    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(decoded.id)
      .select("tokenVersion role status suspendedUntil")
      .lean();
    if (!user)
      return res
        .status(401)
        .json({ success: false, message: "Invalid token" });
    const tokenVersion = typeof decoded.tokenVersion === "number" ? decoded.tokenVersion : 0;
    if ((user.tokenVersion || 0) !== tokenVersion) {
      return res
        .status(401)
        .json({ success: false, message: "Session expired" });
    }
    // Status check
    if (user.status === "banned") {
      return res
        .status(403)
        .json({ success: false, message: "Account banned", reason: user.statusReason });
    }
    if (user.status === "suspended") {
      if (user.suspendedUntil && new Date() < user.suspendedUntil) {
        return res
          .status(403)
          .json({
            success: false,
            message: "Account suspended",
            reason: user.statusReason,
            suspendedUntil: user.suspendedUntil,
          });
      }
      // Auto-restore if suspension expired
      await User.updateOne({ _id: user._id }, { $set: { status: "active", suspendedUntil: null, statusReason: "" } });
    }
    req.userId = decoded.id;
    req.tokenVersion = tokenVersion;
    req.userRole = user.role;
    req.userStatus = user.status;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: "Invalid token" });
  }
};

const requireRole = (...roles) => (req, res, next) => {
  if (!req.userRole || !roles.includes(req.userRole)) {
    return res.status(403).json({ success: false, message: "Forbidden" });
  }
  next();
};

module.exports = authMiddleware;
module.exports.requireRole = requireRole;