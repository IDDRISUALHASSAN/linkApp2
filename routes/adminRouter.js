const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const createRateLimiter = require("../middleware/rateLimit");
const authMiddleware = require("../middleware/auth");
const { requireRole } = authMiddleware;
const User = require("../model/user");
const Video = require("../model/video");
const Comment = require("../model/comment");
const Report = require("../model/report");
const AuditLog = require("../model/auditLog");
const { sendPushNotification, collectExpoPushTokens } = require("../services/push");
const { isFirebaseConfigured } = require("../config/firebaseAdmin");
const { sendSmsOtp, verifyOtp, generateOtp } = require("../services/mnotifyOtp");
const {
  isAdminRole,
  resolveAdminRole,
  resolvePermissions,
  requirePermission,
} = require("../middleware/permission");
const router = express.Router();

// Admin 2FA: request OTP
router.post("/admin/request-otp", authMiddleware, requireRole("admin", "moderator"), async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    const otp = generateOtp();
    try {
      await sendSmsOtp(user.PhoneNumber, otp);
    } catch (error) {
      console.error("Admin OTP send failed:", error.message);
      const missingSmsConfig = [
        "mNotify API key is not configured",
        "mNotify SMS sender ID is not configured",
      ].includes(error.message);
      return res.status(missingSmsConfig ? 503 : 502).json({
        success: false,
        message: missingSmsConfig
          ? "Admin OTP SMS is not configured. Set MNOTIFY_API_KEY and MNOTIFY_SENDER_ID in the backend environment."
          : "Could not send OTP SMS. Check the backend's mNotify settings and delivery status, then try again.",
      });
    }
    user.adminOtp = otp;
    user.adminOtpExpires = new Date(Date.now() + 5 * 60 * 1000);
    user.adminOtpAttempts = 0;
    await user.save();
    await audit(req, "admin_otp_request", "user", user._id, "");
    res.json({ success: true, message: "OTP sent" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// Admin 2FA: verify OTP and issue short-lived admin token
router.post("/admin/verify-otp", authMiddleware, requireRole("admin", "moderator"), async (req, res) => {
  try {
    const { otp } = req.body;
    if (!otp) return res.status(400).json({ success: false, message: "OTP required" });
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    if (!user.adminOtpExpires || new Date() > user.adminOtpExpires)
      return res.status(400).json({ success: false, message: "OTP expired" });
    if (user.adminOtpAttempts >= 5)
      return res.status(429).json({ success: false, message: "Too many attempts" });
    user.adminOtpAttempts += 1;
    const ok = verifyOtp(otp, user.adminOtp);
    if (!ok) {
      await user.save();
      return res.status(400).json({ success: false, message: "Invalid OTP" });
    }
    // Issue short-lived admin token (5 min)
    const adminToken = jwt.sign(
      { id: user._id, tokenVersion: user.tokenVersion, admin: true },
      process.env.JWT_SECRET,
      { expiresIn: "5m" },
    );
    user.adminOtp = undefined;
    user.adminOtpExpires = undefined;
    user.adminOtpAttempts = 0;
    await user.save();
    await audit(req, "admin_otp_verify", "user", user._id, "");
    res.json({ success: true, adminToken });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// Middleware: require admin token (short-lived) for destructive admin actions
// Applied per-route below via requireAdminToken
const requireAdminToken = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ success: false, message: "No token" });
  const token = authHeader.split(" ")[1];
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded.admin) return res.status(403).json({ success: false, message: "Admin token required" });
    req.userId = decoded.id;
    req.adminToken = true;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: "Invalid or expired admin token" });
  }
};

// Strict rate limit for admin routes
const adminLimiter = createRateLimiter(15 * 60 * 1000, 100); // 100 req/15min

// Public admin routes that must NOT require an existing admin token
const PUBLIC_ADMIN_PATHS = [
  "/admin/login",
  "/admin/password-reset-request",
  "/admin/password-reset",
];
router.use((req, res, next) => {
  if (PUBLIC_ADMIN_PATHS.includes(req.path)) return next();
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ success: false, message: "No token" });
  const token = authHeader.split(" ")[1];
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded.admin) return res.status(403).json({ success: false, message: "Admin token required. Complete OTP verification first." });
    req.userId = decoded.id;
    req.adminToken = true;
    // load role
  User.findById(decoded.id)
    .select(
      "role status adminRole adminPermissions adminDeactivated suspendedUntil",
    )
    .lean()
    .then((u) => {
      if (!u || u.status !== "active")
        return res.status(403).json({ success: false, message: "Account not active" });
      if (u.adminDeactivated)
        return res.status(403).json({ success: false, message: "Administrator account deactivated" });
      if (!isAdminRole(u)) return res.status(403).json({ success: false, message: "Forbidden" });
      req.userRole = u.role;
      req.adminRole = resolveAdminRole(u);
      req.adminPermissions = resolvePermissions(u);
      req.adminUser = u;
      next();
    })
    .catch(() => res.status(401).json({ success: false, message: "Invalid token" }));
  } catch (err) {
    return res.status(401).json({ success: false, message: "Invalid or expired admin token" });
  }
});
router.use(adminLimiter);

// Helper: force-disconnect a user's active Socket.IO connections after a
// suspension or ban so HTTP and realtime state stay consistent.
const disconnectUserSockets = (req, targetUser) => {
  try {
    const io = req.app?.get?.("io") || global.__io;
    if (!io || !targetUser) return;
    const phoneNumber = targetUser.PhoneNumber;
    if (!phoneNumber) return;
    for (const [, socket] of io.of("/").sockets) {
      if (socket.data?.phoneNumber === phoneNumber) {
        socket.emit("sessionEnded", { reason: targetUser.status });
        socket.disconnect(true);
      }
    }
  } catch (e) {
    console.error("Socket disconnect failed:", e.message);
  }
};

// Helper: write audit log
const audit = async (req, action, targetType, targetId, reason = "", extra = {}) => {
  try {
    await AuditLog.create({
      admin: (extra && extra.adminId) || req.userId,
      action,
      targetType,
      targetId: String(targetId),
      reason,
      ip: req.ip || req.headers?.["x-forwarded-for"] || "",
      userAgent: req.headers?.["user-agent"] || "",
    });
  } catch (e) {
    console.error("Audit log failed:", e.message);
  }
};

// Helper: notify user
const notifyUser = async (userId, title, body) => {
  try {
    const user = await User.findById(userId)
      .select("expoPushToken expoPushTokens")
      .lean();
    if (!user) return;
    const tokens = collectExpoPushTokens(user);
    if (tokens.length) await sendPushNotification(tokens, title, body, { type: "moderation" });
  } catch (e) {
    console.error("Notify failed:", e.message);
  }
};

// GET /admin/stats
router.get("/admin/stats", requirePermission(["analytics.view", "users.view"]), async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [users, videos, comments, reports, newUsers, newUploads, newReports] = await Promise.all([
      User.countDocuments(),
      Video.countDocuments({ deletedAt: { $exists: false } }),
      Comment.countDocuments({ deletedAt: { $exists: false } }),
      Report.countDocuments(),
      User.countDocuments({ createdAt: { $gte: since } }),
      Video.countDocuments({ createdAt: { $gte: since } }),
      Report.countDocuments({ createdAt: { $gte: since } }),
    ]);
    const last30Days = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      d.setHours(0, 0, 0, 0);
      const next = new Date(d);
      next.setDate(next.getDate() + 1);
      const [u, v, r] = await Promise.all([
        User.countDocuments({ createdAt: { $gte: d, $lt: next } }),
        Video.countDocuments({ createdAt: { $gte: d, $lt: next } }),
        Report.countDocuments({ createdAt: { $gte: d, $lt: next } }),
      ]);
      last30Days.push({ date: d.toISOString().slice(0, 10), users: u, uploads: v, reports: r });
    }
    res.json({
      success: true,
      data: {
        totals: { users, videos, comments, reports },
        last30DaysNew: { users: newUsers, uploads: newUploads, reports: newReports },
        daily: last30Days,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// GET /admin/reports
router.get("/admin/reports", requirePermission("reports.view"), async (req, res) => {
  try {
    const { status, type } = req.query;
    const cursor = req.query.cursor;
    const limit = 20;
    const filter = {};
    if (status) filter.status = status;
    if (type) filter.targetType = type;
    if (cursor) filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    const reports = await Report.find(filter).sort({ _id: -1 }).limit(limit + 1).lean();
    const hasMore = reports.length > limit;
    const items = hasMore ? reports.slice(0, limit) : reports;
    const nextCursor = hasMore ? items[items.length - 1]._id.toString() : null;
    res.json({ success: true, data: items, nextCursor });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// GET /admin/reports/:id
router.get("/admin/reports/:id", requirePermission("reports.view"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    const report = await Report.findById(req.params.id).lean();
    if (!report) return res.status(404).json({ success: false, message: "Report not found" });
    res.json({ success: true, data: report });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/reports/:id/resolve
router.post("/admin/reports/:id/resolve", requirePermission("reports.resolve"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    const { action, reason, days } = req.body;
    const allowed = ["dismiss", "remove_content", "warn", "suspend", "ban"];
    if (!allowed.includes(action))
      return res.status(400).json({ success: false, message: "Invalid action" });
    const report = await Report.findById(req.params.id);
    if (!report) return res.status(404).json({ success: false, message: "Report not found" });
    if (report.status === "resolved" || report.status === "dismissed")
      return res.status(400).json({ success: false, message: "Already handled" });

    report.status = action === "dismiss" ? "dismissed" : "resolved";
    report.handledBy = req.userId;
    report.resolution = action;
    report.resolvedAt = new Date();
    if (reason) report.details = (report.details || "") + `\nResolution: ${reason}`;
    await report.save();

    // Execute action
    if (action === "remove_content") {
      if (report.targetType === "video") {
        await Video.findByIdAndUpdate(report.targetId, { deletedAt: new Date(), deletedReason: reason });
        const v = await Video.findById(report.targetId).select("userId").lean();
        if (v?.userId) await notifyUser(v.userId, "Content removed", `Your video was removed: ${reason}`);
      } else if (report.targetType === "comment") {
        await Comment.findByIdAndUpdate(report.targetId, { deletedAt: new Date(), deletedReason: reason });
      }
    } else if (action === "warn") {
      const targetUser = report.targetType === "user" ? report.targetId : null;
      if (targetUser) await notifyUser(targetUser, "Warning", reason);
    } else if (action === "suspend" || action === "ban") {
      const targetUser = report.targetType === "user" ? report.targetId : null;
      if (targetUser && mongoose.isValidObjectId(targetUser)) {
        const update = action === "ban"
          ? { status: "banned", statusReason: reason, tokenVersion: (await User.findById(targetUser).select("tokenVersion").lean())?.tokenVersion + 1 || 1 }
          : { status: "suspended", suspendedUntil: new Date(Date.now() + (days || 7) * 86400000), statusReason: reason };
        await User.findByIdAndUpdate(targetUser, update);
        await notifyUser(targetUser, action === "ban" ? "Account banned" : "Account suspended", reason);
      }
    }

    await audit(req, "report_resolve", "report", report._id, reason);
    res.json({ success: true, data: report });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// GET /admin/users
router.get("/admin/users", requirePermission("users.view"), async (req, res) => {
  try {
    const { search, status } = req.query;
    const cursor = req.query.cursor;
    const limit = 20;
    const filter = {};
    if (status) filter.status = status;
    if (search) filter.$or = [{ name: new RegExp(search, "i") }, { PhoneNumber: new RegExp(search, "i") }, { username: new RegExp(search, "i") }];
    if (cursor) filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    const users = await User.find(filter)
      .select("name username PhoneNumber role status suspendedUntil createdAt")
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean();
    const hasMore = users.length > limit;
    const items = hasMore ? users.slice(0, limit) : users;
    const nextCursor = hasMore ? items[items.length - 1]._id.toString() : null;
    res.json({ success: true, data: items, nextCursor });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// GET /admin/users/:id
router.get("/admin/users/:id", requirePermission("users.view"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    const user = await User.findById(req.params.id)
      .select("name username PhoneNumber role status suspendedUntil statusReason createdAt followersCount followingCount isPrivate")
      .lean();
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    res.json({ success: true, data: user });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/users/:id/suspend
router.post("/admin/users/:id/suspend", requirePermission("users.suspend"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    if (req.params.id === req.userId)
      return res.status(403).json({ success: false, message: "Cannot modify yourself" });
    const { reason, days } = req.body;
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: "User not found" });
    if (target.role === "admin" && req.userRole !== "admin")
      return res.status(403).json({ success: false, message: "Cannot suspend admin" });
    if ((target.adminRole === "super_admin" || target.role === "admin") && req.adminRole !== "super_admin")
      return res.status(403).json({ success: false, message: "Only a Super Admin can suspend an administrator account" });
    target.status = "suspended";
    target.suspendedUntil = new Date(Date.now() + (days || 7) * 86400000);
    target.statusReason = reason || "";
    await target.save();
    disconnectUserSockets(req, target);
    await notifyUser(target._id, "Account suspended", reason || "Your account has been suspended");
    await audit(req, "user_suspend", "user", target._id, reason);
    res.json({ success: true, data: { status: target.status, suspendedUntil: target.suspendedUntil } });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/users/:id/ban
router.post("/admin/users/:id/ban", requirePermission("users.ban"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    if (req.params.id === req.userId)
      return res.status(403).json({ success: false, message: "Cannot modify yourself" });
    const { reason } = req.body;
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: "User not found" });
    if (target.role === "admin")
      return res.status(403).json({ success: false, message: "Cannot ban admin" });
    if (target.adminRole === "super_admin" && req.adminRole !== "super_admin")
      return res.status(403).json({ success: false, message: "Only a Super Admin can ban an administrator account" });
    // Last admin check
    if (target.role === "admin" || target.adminRole === "super_admin") {
      const adminCount = await User.countDocuments({
        $or: [{ role: "admin", adminRole: "super_admin" }],
        status: { $ne: "banned" },
        _id: { $ne: target._id },
      });
      if (adminCount <= 0) return res.status(403).json({ success: false, message: "Cannot ban the last Super Admin" });
    }
    target.status = "banned";
    target.statusReason = reason || "";
    target.tokenVersion = (target.tokenVersion || 0) + 1;
    await target.save();
    disconnectUserSockets(req, target);
    await notifyUser(target._id, "Account banned", reason || "Your account has been banned");
    await audit(req, "user_ban", "user", target._id, reason);
    res.json({ success: true, data: { status: target.status } });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/users/:id/restore
router.post("/admin/users/:id/restore", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: "User not found" });
    // Never allow demoting/suspending the last super admin
    if ((target.adminRole === "super_admin" || target.role === "admin") && req.adminRole !== "super_admin")
      return res.status(403).json({ success: false, message: "Only a Super Admin can modify an administrator account" });
    target.status = "active";
    target.suspendedUntil = null;
    target.statusReason = "";
    await target.save();
    await audit(req, "user_restore", "user", target._id, req.body?.reason || "");
    res.json({ success: true, data: { status: target.status } });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/users/:id/force-logout
router.post("/admin/users/:id/force-logout", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: "User not found" });
    target.tokenVersion = (target.tokenVersion || 0) + 1;
    await target.save();
    disconnectUserSockets(req, target);
    await audit(req, "user_force_logout", "user", target._id, req.body?.reason || "");
    res.json({ success: true, message: "User logged out" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/users/:id/role (admin only)
router.post("/admin/users/:id/role", requirePermission("users.role"), requireRole("admin"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    if (req.params.id === req.userId)
      return res.status(403).json({ success: false, message: "Cannot change own role" });
    const { role, reason } = req.body;
    if (!["user", "moderator", "admin"].includes(role))
      return res.status(400).json({ success: false, message: "Invalid role" });
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: "User not found" });
    // Last admin check for demotion
    if (target.role === "admin" && role !== "admin") {
      const adminCount = await User.countDocuments({ role: "admin", status: { $ne: "banned" } });
      if (adminCount <= 1) return res.status(403).json({ success: false, message: "Cannot demote last admin" });
    }
    const oldRole = target.role;
    target.role = role;
    await target.save();
    await audit(req, "role_change", "user", target._id, reason || `changed from ${oldRole} to ${role}`);
    res.json({ success: true, data: { role: target.role } });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// GET /admin/videos
router.get("/admin/videos", async (req, res) => {
  try {
    const { search } = req.query;
    const cursor = req.query.cursor;
    const limit = 20;
    const filter = { deletedAt: { $exists: false } };
    if (search) filter.$or = [{ title: new RegExp(search, "i") }, { description: new RegExp(search, "i") }];
    if (cursor) filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    const videos = await Video.find(filter).sort({ _id: -1 }).limit(limit + 1).lean();
    const hasMore = videos.length > limit;
    const items = hasMore ? videos.slice(0, limit) : videos;
    const nextCursor = hasMore ? items[items.length - 1]._id.toString() : null;
    res.json({ success: true, data: items, nextCursor });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// DELETE /admin/videos/:id (soft delete)
router.delete("/admin/videos/:id", requirePermission("content.moderate"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    const { reason } = req.body || {};
    const video = await Video.findById(req.params.id);
    if (!video) return res.status(404).json({ success: false, message: "Video not found" });
    if (video.deletedAt) return res.status(400).json({ success: false, message: "Already deleted" });
    video.deletedAt = new Date();
    video.deletedReason = reason || "";
    video.purgeAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await video.save();
    // Remove Cloudinary asset only at final purge (scheduled job) — keep for 30 days
    const owner = await User.findById(video.userId).select("_id").lean();
    if (owner) await notifyUser(owner._id, "Content removed", reason || "Your video was removed");
    await audit(req, "video_soft_delete", "video", video._id, reason);
    res.json({ success: true, message: "Video soft-deleted, will be purged in 30 days" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// DELETE /admin/comments/:id (soft delete)
router.delete("/admin/comments/:id", requirePermission("content.moderate"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid id" });
    const { reason } = req.body || {};
    const comment = await Comment.findById(req.params.id);
    if (!comment) return res.status(404).json({ success: false, message: "Comment not found" });
    if (comment.deletedAt) return res.status(400).json({ success: false, message: "Already deleted" });
    comment.deletedAt = new Date();
    comment.deletedReason = reason || "";
    await comment.save();
    await audit(req, "comment_soft_delete", "comment", comment._id, reason);
    res.json({ success: true, message: "Comment soft-deleted" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/broadcast (admin only)
router.post("/admin/broadcast", requirePermission("announcements.manage"), requireRole("admin"), async (req, res) => {
  try {
    const { title, body, confirm } = req.body;
    if (confirm !== true) return res.status(400).json({ success: false, message: "confirm flag required" });
    if (!title || !body) return res.status(400).json({ success: false, message: "title and body required" });
    const users = await User.find({ status: "active" })
      .select("expoPushToken expoPushTokens")
      .lean();
    const allTokens = [];
    for (const u of users) allTokens.push(...collectExpoPushTokens(u));
    const tokens = [...new Set(allTokens)];
    // Batch send (services/push.js chunks internally too; this spreads load)
    const batchSize = 500;
    let sent = 0;
    for (let i = 0; i < tokens.length; i += batchSize) {
      const batch = tokens.slice(i, i + batchSize);
      const r = await sendPushNotification(batch, title, body, { type: "broadcast" });
      sent += r.accepted || 0;
    }
    await audit(req, "broadcast", "broadcast", "all", title);
    res.json({ success: true, message: `Broadcast sent to ${sent} devices` });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// GET /admin/audit
router.get("/admin/audit", requirePermission("audit_logs.view"), async (req, res) => {
  try {
    const cursor = req.query.cursor;
    const limit = 50;
    const filter = {};
    if (cursor) filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    const logs = await AuditLog.find(filter).sort({ _id: -1 }).limit(limit + 1).populate("admin", "name PhoneNumber").lean();
    const hasMore = logs.length > limit;
    const items = hasMore ? logs.slice(0, limit) : logs;
    const nextCursor = hasMore ? items[items.length - 1]._id.toString() : null;
    res.json({ success: true, data: items, nextCursor });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/login — phone + password, admin role required
router.post("/admin/login", async (req, res) => {
  try {
    const { PhoneNumber, password } = req.body;
    if (!PhoneNumber || !password) {
      return res.status(400).json({ success: false, message: "Phone number and password required" });
    }
    const normalizedPhone = require("../services/mnotifyOtp").normalizePhoneNumber(PhoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({ success: false, message: "Invalid phone number format" });
    }
    const user = await User.findOne({ PhoneNumber: normalizedPhone });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    if (user.role !== "admin") {
      return res.status(403).json({ success: false, message: "you are not registed" });
    }
    if (user.status === "banned") {
      return res.status(403).json({ success: false, message: "Account banned" });
    }
    if (user.status === "suspended") {
      if (user.suspendedUntil && new Date() < user.suspendedUntil) {
        return res.status(403).json({ success: false, message: "Account suspended" });
      }
      await User.updateOne({ _id: user._id }, { $set: { status: "active", suspendedUntil: null, statusReason: "" } });
    }
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      await User.findByIdAndUpdate(user._id, {
        $push: {
          loginHistory: {
            $each: [{ at: new Date(), ip: req.ip || "", userAgent: req.headers["user-agent"] || "", success: false }],
            $slice: -20,
          },
        },
      });
      await audit(req, "admin_login_failed", "user", user._id, "Invalid password", { adminId: user._id });
      return res.status(400).json({ success: false, message: "Invalid credentials" });
    }
    await User.findByIdAndUpdate(user._id, {
      $set: { lastLoginAt: new Date() },
      $push: {
        loginHistory: {
          $each: [{ at: new Date(), ip: req.ip || "", userAgent: req.headers["user-agent"] || "", success: true }],
          $slice: -20,
        },
      },
    });
    await audit(req, "admin_login", "user", user._id, "", { adminId: user._id });
    const token = jwt.sign(
      { id: user._id, tokenVersion: user.tokenVersion, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: "30d" },
    );
    res.json({ success: true, token, user: { _id: user._id, name: user.name, PhoneNumber: user.PhoneNumber, role: user.role } });
  } catch (err) {
    console.error("admin/login error:", err);
    res.status(500).json({ success: false, message: "Server error", detail: err.message });
  }
});

// POST /admin/password-reset-request — request OTP for password reset
router.post("/admin/password-reset-request", async (req, res) => {
  try {
    const { PhoneNumber } = req.body;
    if (!PhoneNumber) {
      return res.status(400).json({ success: false, message: "Phone number required" });
    }
    const normalizedPhone = require("../services/mnotifyOtp").normalizePhoneNumber(PhoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({ success: false, message: "Invalid phone number format" });
    }
    const user = await User.findOne({ PhoneNumber: normalizedPhone, role: "admin" });
    if (!user) {
      return res.status(404).json({ success: false, message: "you are not registed" });
    }
    const otp = generateOtp();
    try {
      await sendSmsOtp(normalizedPhone, otp);
    } catch (smsError) {
      console.error("Admin password reset OTP send failed:", smsError.message || smsError);
      return res.status(502).json({
        success: false,
        message: "Could not send password reset OTP. Please try again.",
      });
    }
    user.otp = otp;
    user.otpExpires = new Date(Date.now() + 10 * 60 * 1000);
    user.otpPurpose = "password_reset";
    await user.save();
    res.json({ success: true, message: "OTP sent for password reset" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// POST /admin/password-reset — verify OTP and set new password
router.post("/admin/password-reset", async (req, res) => {
  try {
    const { PhoneNumber, otp, newPassword } = req.body;
    if (!PhoneNumber || !otp || !newPassword) {
      return res.status(400).json({ success: false, message: "Phone number, OTP, and new password required" });
    }
    const normalizedPhone = require("../services/mnotifyOtp").normalizePhoneNumber(PhoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({ success: false, message: "Invalid phone number format" });
    }
    const user = await User.findOne({ PhoneNumber: normalizedPhone, role: "admin" });
    if (!user) {
      return res.status(404).json({ success: false, message: "you are not registed" });
    }
    if (!user.otp || !user.otpExpires || new Date() > user.otpExpires) {
      return res.status(400).json({ success: false, message: "OTP expired or not requested" });
    }
    if (user.otp !== otp) {
      return res.status(400).json({ success: false, message: "Invalid OTP" });
    }
    if (user.otpPurpose !== "password_reset") {
      return res.status(400).json({ success: false, message: "OTP not intended for password reset" });
    }
    user.password = await bcrypt.hash(newPassword, 10);
    user.otp = undefined;
    user.otpExpires = undefined;
    user.otpPurpose = undefined;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    res.json({ success: true, message: "Password reset successful" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

module.exports = router;