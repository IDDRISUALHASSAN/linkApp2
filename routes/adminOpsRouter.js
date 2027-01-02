// Platform-administration routes extending the existing admin system.
// All routes sit behind the same short-lived admin-token guard as
// routes/adminRouter.js (mounted in server.js after that router).
const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const createRateLimiter = require("../middleware/rateLimit");
const User = require("../model/user");
const Group = require("../model/group");
const GroupMember = require("../model/groupMember");
const GroupMessage = require("../model/groupMessage");
const Message = require("../model/message");
const Video = require("../model/video");
const Comment = require("../model/comment");
const Report = require("../model/report");
const AuditLog = require("../model/auditLog");
const PlatformSetting = require("../model/platformSetting");
const Announcement = require("../model/announcement");
const {
  sendPushNotification,
  collectExpoPushTokens,
} = require("../services/push");
const { normalizePhoneNumber } = require("../services/mnotifyOtp");
const {
  PERMISSIONS,
  requirePermission,
  resolveAdminRole,
} = require("../middleware/permission");

const router = express.Router();
const adminLimiter = createRateLimiter(15 * 60 * 1000, 200);
router.use(adminLimiter);

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

// Guard: must already carry a valid short-lived admin token (set by the
// adminRouter-level guard, which runs first in server.js mount order).
const guard = (req, res, next) => {
  if (!req.adminToken || !req.adminUser) {
    return res.status(401).json({
      success: false,
      message: "Admin token required. Complete OTP verification first.",
    });
  }
  next();
};
router.use(guard);

const audit = async (
  req,
  action,
  targetType,
  targetId,
  reason = "",
  extra = {},
) => {
  try {
    await AuditLog.create({
      admin: req.userId,
      action,
      targetType,
      targetId: String(targetId),
      reason,
      ip: req.ip || req.headers?.["x-forwarded-for"] || "",
      userAgent: req.headers?.["user-agent"] || "",
      ...extra,
    });
  } catch (e) {
    console.error("Audit log failed:", e.message);
  }
};

const disconnectUserSockets = (req, targetUser) => {
  try {
    const io = req.app?.get?.("io") || global.__io;
    if (!io || !targetUser?.PhoneNumber) return;
    for (const [, socket] of io.of("/").sockets) {
      if (socket.data?.phoneNumber === targetUser.PhoneNumber) {
        socket.emit("sessionEnded", { reason: targetUser.status });
        socket.disconnect(true);
      }
    }
  } catch (e) {
    console.error("Socket disconnect failed:", e.message);
  }
};

const notifyUser = async (userId, title, body) => {
  try {
    const user = await User.findById(userId)
      .select("expoPushToken expoPushTokens")
      .lean();
    if (!user) return;
    const tokens = collectExpoPushTokens(user);
    if (tokens.length)
      await sendPushNotification(tokens, title, body, { type: "moderation" });
  } catch (e) {
    console.error("Notify failed:", e.message);
  }
};

/* ============================ ADMINISTRATOR MANAGEMENT ============================ */

// GET /admin/admins — list platform administrators
router.get(
  "/admin/admins",
  requirePermission("admins.manage"),
  async (req, res) => {
    try {
      const admins = await User.find({
        $or: [
          { adminRole: { $in: ["super_admin", "moderator", "support_admin"] } },
          { role: "admin" },
          { role: "moderator" },
        ],
      })
        .select(
          "name username PhoneNumber role adminRole adminPermissions adminDeactivated status lastLoginAt createdAt",
        )
        .sort({ createdAt: -1 })
        .lean();
      res.json({
        success: true,
        data: admins.map((a) => ({ ...a, platformRole: resolveAdminRole(a) })),
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /admin/admins — create a new administrator account
router.post(
  "/admin/admins",
  requirePermission("admins.manage"),
  async (req, res) => {
    try {
      if (req.adminRole !== "super_admin")
        return res
          .status(403)
          .json({
            success: false,
            message: "Only a Super Admin can create administrators",
          });
      const { name, PhoneNumber, password, platformRole, permissions } =
        req.body;
      if (!name || !PhoneNumber || !password || password.length < 8)
        return res
          .status(400)
          .json({
            success: false,
            message:
              "name, PhoneNumber and a password of at least 8 characters are required",
          });
      const normalized = normalizePhoneNumber(PhoneNumber);
      if (!normalized)
        return res
          .status(400)
          .json({ success: false, message: "Invalid phone number" });
      if (!["super_admin", "moderator", "support_admin"].includes(platformRole))
        return res
          .status(400)
          .json({ success: false, message: "Invalid platformRole" });
      const invalidPerms = (permissions || []).filter(
        (p) => !PERMISSIONS.includes(p),
      );
      if (invalidPerms.length)
        return res
          .status(400)
          .json({
            success: false,
            message: `Unknown permissions: ${invalidPerms.join(", ")}`,
          });
      const existing = await User.findOne({ PhoneNumber: normalized }).lean();
      if (existing)
        return res
          .status(409)
          .json({
            success: false,
            message: "An account with this phone number already exists",
          });
      const user = await User.create({
        name,
        PhoneNumber: normalized,
        password: await bcrypt.hash(password, 10),
        role: "moderator",
        adminRole: platformRole,
        adminPermissions:
          platformRole === "super_admin" ? [] : permissions || [],
        isVerified: true,
        status: "active",
      });
      await audit(
        req,
        "admin_created",
        "user",
        user._id,
        `platformRole=${platformRole}`,
      );
      res.status(201).json({
        success: true,
        data: {
          _id: user._id,
          name,
          PhoneNumber: user.PhoneNumber,
          platformRole,
          permissions: user.adminPermissions,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /admin/admins/:id/role — change platform role + granular permissions
router.post(
  "/admin/admins/:id/role",
  requirePermission("admins.manage"),
  async (req, res) => {
    try {
      if (req.adminRole !== "super_admin")
        return res
          .status(403)
          .json({
            success: false,
            message: "Only a Super Admin can change administrator roles",
          });
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      if (String(req.params.id) === String(req.userId))
        return res
          .status(403)
          .json({ success: false, message: "Cannot change your own role" });
      const { platformRole, permissions } = req.body;
      if (!["super_admin", "moderator", "support_admin"].includes(platformRole))
        return res
          .status(400)
          .json({ success: false, message: "Invalid platformRole" });
      if (platformRole !== "super_admin") {
        const invalidPerms = (permissions || []).filter(
          (p) => !PERMISSIONS.includes(p),
        );
        if (invalidPerms.length)
          return res
            .status(400)
            .json({
              success: false,
              message: `Unknown permissions: ${invalidPerms.join(", ")}`,
            });
      }
      const target = await User.findById(req.params.id);
      if (!target)
        return res
          .status(404)
          .json({ success: false, message: "Administrator not found" });
      // Last super-admin protection
      if (
        target.adminRole === "super_admin" &&
        platformRole !== "super_admin"
      ) {
        const superAdmins = await User.countDocuments({
          adminRole: "super_admin",
          status: "active",
          adminDeactivated: false,
          _id: { $ne: target._id },
        });
        if (superAdmins === 0)
          return res
            .status(403)
            .json({
              success: false,
              message: "Cannot demote the last Super Admin",
            });
      }
      target.adminRole = platformRole;
      target.role = "moderator";
      target.adminPermissions =
        platformRole === "super_admin" ? [] : permissions || [];
      target.tokenVersion = (target.tokenVersion || 0) + 1; // revoke old sessions
      await target.save();
      await audit(
        req,
        "admin_role_change",
        "user",
        target._id,
        `to ${platformRole}`,
      );
      res.json({
        success: true,
        data: {
          _id: target._id,
          adminRole: target.adminRole,
          permissions: target.adminPermissions,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /admin/admins/:id/deactivate
router.post(
  "/admin/admins/:id/deactivate",
  requirePermission("admins.manage"),
  async (req, res) => {
    try {
      if (req.adminRole !== "super_admin")
        return res
          .status(403)
          .json({
            success: false,
            message: "Only a Super Admin can deactivate administrators",
          });
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      if (String(req.params.id) === String(req.userId))
        return res
          .status(403)
          .json({ success: false, message: "Cannot deactivate yourself" });
      const target = await User.findById(req.params.id);
      if (!target)
        return res
          .status(404)
          .json({ success: false, message: "Administrator not found" });
      if (target.adminRole === "super_admin") {
        const superAdmins = await User.countDocuments({
          adminRole: "super_admin",
          adminDeactivated: false,
          status: "active",
          _id: { $ne: target._id },
        });
        if (superAdmins === 0)
          return res
            .status(403)
            .json({
              success: false,
              message: "Cannot deactivate the last Super Admin",
            });
      }
      target.adminDeactivated = true;
      target.tokenVersion = (target.tokenVersion || 0) + 1;
      await target.save();
      disconnectUserSockets(req, target);
      await audit(
        req,
        "admin_deactivated",
        "user",
        target._id,
        req.body?.reason || "",
      );
      res.json({ success: true, data: { adminDeactivated: true } });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /admin/admins/:id/reactivate
router.post(
  "/admin/admins/:id/reactivate",
  requirePermission("admins.manage"),
  async (req, res) => {
    try {
      if (req.adminRole !== "super_admin")
        return res
          .status(403)
          .json({
            success: false,
            message: "Only a Super Admin can reactivate administrators",
          });
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const target = await User.findById(req.params.id);
      if (!target)
        return res
          .status(404)
          .json({ success: false, message: "Administrator not found" });
      target.adminDeactivated = false;
      target.status = "active";
      target.suspendedUntil = null;
      await target.save();
      await audit(req, "admin_reactivated", "user", target._id, "");
      res.json({ success: true, data: { adminDeactivated: false } });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// GET /admin/admins/:id/logins — login history
router.get(
  "/admin/admins/:id/logins",
  requirePermission(["admins.manage", "security.view"]),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const target = await User.findById(req.params.id)
        .select("name PhoneNumber loginHistory lastLoginAt")
        .lean();
      if (!target)
        return res
          .status(404)
          .json({ success: false, message: "Administrator not found" });
      res.json({
        success: true,
        data: {
          lastLoginAt: target.lastLoginAt,
          logins: (target.loginHistory || []).reverse(),
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

/* ============================ USER MANAGEMENT EXTENSIONS ============================ */

// GET /admin/users/:id/overview — profile + group memberships + recent activity
router.get(
  "/admin/users/:id/overview",
  requirePermission("users.view"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const user = await User.findById(req.params.id)
        .select(
          "name username PhoneNumber bio profilePic isVerified role adminRole status suspendedUntil statusReason createdAt online lastSeen followersCount followingCount isPrivate loginHistory lastLoginAt",
        )
        .lean();
      if (!user)
        return res
          .status(404)
          .json({ success: false, message: "User not found" });
      const memberships = await GroupMember.find({ user: user._id })
        .populate("group", "name status memberCount picture")
        .limit(50)
        .lean();
      const [videosCount, reportsAgainst, messagesSent, messagesReceived] =
        await Promise.all([
          Video.countDocuments({
            user: user._id,
            deletedAt: { $exists: false },
          }),
          Report.countDocuments({
            targetType: "user",
            targetId: String(user._id),
          }),
          Message.countDocuments({ from: user.PhoneNumber }),
          Message.countDocuments({ to: user.PhoneNumber }),
        ]);
      res.json({
        success: true,
        data: {
          user,
          groups: memberships
            .filter((m) => m.group)
            .map((m) => ({
              _id: m.group._id,
              name: m.group.name,
              status: m.group.status,
              role: m.role,
            })),
          stats: {
            videosCount,
            reportsAgainst,
            messagesSent,
            messagesReceived,
          },
          recentLogins: (user.loginHistory || []).slice(-10).reverse(),
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// DELETE /admin/users/:id — safe account deletion (data-retention aware)
router.delete(
  "/admin/users/:id",
  requirePermission("users.delete"),
  requireSuperAdmin(),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      if (String(req.params.id) === String(req.userId))
        return res
          .status(403)
          .json({ success: false, message: "Cannot delete your own account" });
      const target = await User.findById(req.params.id);
      if (!target)
        return res
          .status(404)
          .json({ success: false, message: "User not found" });
      if (target.adminRole || target.role === "admin")
        return res
          .status(403)
          .json({
            success: false,
            message: "Use administrator management to remove an administrator",
          });
      const { reason } = req.body || {};
      if (!reason)
        return res
          .status(400)
          .json({ success: false, message: "Deletion reason required" });

      const cloudinary = require("../cloudinary");
      const videos = await Video.find({ user: target._id })
        .select("_id publicId")
        .lean();
      const videoIds = videos.map((v) => v._id);
      for (const v of videos) {
        if (v.publicId) {
          try {
            await cloudinary.uploader.destroy(v.publicId, {
              resource_type: "video",
            });
          } catch {}
        }
      }
      await Comment.deleteMany({
        $or: [{ user: target._id }, { video: { $in: videoIds } }],
      });
      const Notification = require("../model/notification");
      await Notification.deleteMany({
        $or: [
          { recipient: target._id },
          { sender: target._id },
          { video: { $in: videoIds } },
        ],
      });
      await Video.updateMany(
        { likes: target._id },
        { $pull: { likes: target._id }, $inc: { likesCount: -1 } },
      );
      await Comment.updateMany(
        { likes: target._id },
        { $pull: { likes: target._id }, $inc: { likesCount: -1 } },
      );
      await Video.deleteMany({ user: target._id });
      const Follow = require("../model/follow");
      const following = await Follow.find({ follower: target._id })
        .select("following")
        .lean();
      const followers = await Follow.find({ following: target._id })
        .select("follower")
        .lean();
      await User.updateMany(
        { _id: { $in: following.map((f) => f.following) } },
        { $inc: { followersCount: -1 } },
      );
      await User.updateMany(
        { _id: { $in: followers.map((f) => f.follower) } },
        { $inc: { followingCount: -1 } },
      );
      await Follow.deleteMany({
        $or: [{ follower: target._id }, { following: target._id }],
      });
      await User.updateMany({}, { $pull: { blockedUsers: target._id } });
      await Message.deleteMany({
        $or: [{ from: target.PhoneNumber }, { to: target.PhoneNumber }],
      });
      await GroupMember.deleteMany({ user: target._id });
      await User.deleteOne({ _id: target._id });
      disconnectUserSockets(req, target);
      await audit(req, "user_deleted", "user", target._id, reason);
      res.json({ success: true, message: "Account deleted" });
    } catch (err) {
      console.error("Admin user delete error:", err);
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

function requireSuperAdmin() {
  return (req, res, next) => {
    if (req.adminRole !== "super_admin")
      return res
        .status(403)
        .json({
          success: false,
          message: "Only a Super Admin can delete accounts",
        });
    next();
  };
}

/* ============================ GROUP MANAGEMENT ============================ */

// GET /admin/groups
router.get(
  "/admin/groups",
  requirePermission("groups.view"),
  async (req, res) => {
    try {
      const { search, status } = req.query;
      const cursor = req.query.cursor;
      const limit = 20;
      const filter = {};
      if (status) filter.status = status;
      if (search)
        filter.name = new RegExp(
          search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          "i",
        );
      if (cursor) filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
      const groups = await Group.find(filter)
        .sort({ _id: -1 })
        .limit(limit + 1)
        .populate("owner", "name username PhoneNumber")
        .lean();
      const hasMore = groups.length > limit;
      const items = hasMore ? groups.slice(0, limit) : groups;
      const nextCursor = hasMore
        ? items[items.length - 1]._id.toString()
        : null;
      res.json({ success: true, data: items, nextCursor });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// GET /admin/groups/:id
router.get(
  "/admin/groups/:id",
  requirePermission("groups.view"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const group = await Group.findById(req.params.id)
        .populate("owner", "name username PhoneNumber status")
        .lean();
      if (!group)
        return res
          .status(404)
          .json({ success: false, message: "Group not found" });
      const members = await GroupMember.find({ group: group._id })
        .populate("user", "name username PhoneNumber status")
        .limit(100)
        .lean();
      const messageCount = await GroupMessage.countDocuments({
        group: group._id,
      });
      const reports = await Report.countDocuments({
        targetType: { $in: ["group", "group_message"] },
        $or: [
          { targetId: String(group._id) },
          { "snapshot.groupId": String(group._id) },
        ],
      });
      res.json({
        success: true,
        data: { group, members, messageCount, reports },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /admin/groups/:id/suspend
router.post(
  "/admin/groups/:id/suspend",
  requirePermission("groups.suspend"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const { reason, days } = req.body;
      const group = await Group.findById(req.params.id);
      if (!group)
        return res
          .status(404)
          .json({ success: false, message: "Group not found" });
      if (group.status === "suspended")
        return res
          .status(400)
          .json({ success: false, message: "Already suspended" });
      group.status = "suspended";
      group.statusReason = reason || "";
      group.suspendedUntil = days
        ? new Date(Date.now() + days * 86400000)
        : null;
      await group.save();
      await audit(req, "group_suspend", "group", group._id, reason);
      res.json({ success: true, data: { status: group.status } });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /admin/groups/:id/restore
router.post(
  "/admin/groups/:id/restore",
  requirePermission("groups.suspend"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const group = await Group.findById(req.params.id);
      if (!group)
        return res
          .status(404)
          .json({ success: false, message: "Group not found" });
      group.status = "active";
      group.statusReason = "";
      group.suspendedUntil = null;
      await group.save();
      await audit(req, "group_restore", "group", group._id, "");
      res.json({ success: true, data: { status: group.status } });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// DELETE /admin/groups/:id — remove violating group (soft delete)
router.delete(
  "/admin/groups/:id",
  requirePermission("groups.delete"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const { reason } = req.body || {};
      if (!reason)
        return res
          .status(400)
          .json({ success: false, message: "Deletion reason required" });
      const group = await Group.findById(req.params.id);
      if (!group)
        return res
          .status(404)
          .json({ success: false, message: "Group not found" });
      if (group.status === "deleted")
        return res
          .status(400)
          .json({ success: false, message: "Already deleted" });
      group.status = "deleted";
      group.deletedAt = new Date();
      group.statusReason = reason;
      await group.save();
      await GroupMember.deleteMany({ group: group._id });
      await audit(req, "group_delete", "group", group._id, reason);
      res.json({ success: true, message: "Group deleted" });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

/* ============================ REPORT MANAGEMENT EXTENSIONS ============================ */

// POST /admin/reports/:id/assign
router.post(
  "/admin/reports/:id/assign",
  requirePermission("reports.assign"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const { assignTo } = req.body;
      if (!assignTo || !isValidObjectId(assignTo))
        return res
          .status(400)
          .json({ success: false, message: "assignTo required" });
      const targetAdmin = await User.findById(assignTo)
        .select("adminRole")
        .lean();
      if (!targetAdmin || !resolveAdminRole(targetAdmin))
        return res
          .status(400)
          .json({
            success: false,
            message: "assignTo is not an administrator",
          });
      const report = await Report.findById(req.params.id);
      if (!report)
        return res
          .status(404)
          .json({ success: false, message: "Report not found" });
      report.assignedTo = assignTo;
      report.assignedAt = new Date();
      if (report.status === "open") report.status = "reviewing";
      await report.save();
      await audit(
        req,
        "report_assign",
        "report",
        report._id,
        `assigned to ${assignTo}`,
      );
      res.json({ success: true, data: report });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /admin/reports/:id/notes
router.post(
  "/admin/reports/:id/notes",
  requirePermission("reports.view"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const { text } = req.body;
      if (!text || !String(text).trim())
        return res
          .status(400)
          .json({ success: false, message: "Note text required" });
      const report = await Report.findById(req.params.id);
      if (!report)
        return res
          .status(404)
          .json({ success: false, message: "Report not found" });
      report.notes.push({
        admin: req.userId,
        text: String(text).trim().slice(0, 2000),
        at: new Date(),
      });
      await report.save();
      await audit(req, "report_note", "report", report._id, "");
      res.json({ success: true, data: report });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /admin/reports/:id/escalate
router.post(
  "/admin/reports/:id/escalate",
  requirePermission("reports.assign"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.params.id))
        return res.status(400).json({ success: false, message: "Invalid id" });
      const report = await Report.findById(req.params.id);
      if (!report)
        return res
          .status(404)
          .json({ success: false, message: "Report not found" });
      report.escalated = true;
      report.escalatedAt = new Date();
      report.priority = "high";
      await report.save();
      await audit(
        req,
        "report_escalate",
        "report",
        report._id,
        req.body?.reason || "",
      );
      res.json({ success: true, data: report });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

/* ============================ MESSAGE INVESTIGATION (privacy-gated) ============================ */

// GET /admin/investigate/conversation?from=&to= — access to private message
// content only through authorized moderation investigation; every access is
// audited with a reason. Requires messages.investigate.
router.get(
  "/admin/investigate/messages",
  requirePermission("messages.investigate"),
  async (req, res) => {
    try {
      const { reportId } = req.query;
      const from = normalizePhoneNumber(req.query.from || "");
      const to = normalizePhoneNumber(req.query.to || "");
      if (!from || !to)
        return res
          .status(400)
          .json({
            success: false,
            message: "from and to phone numbers required",
          });
      if (!reportId || !isValidObjectId(reportId))
        return res
          .status(400)
          .json({
            success: false,
            message:
              "reportId required — investigations must be linked to a report",
          });
      const report = await Report.findById(reportId).lean();
      if (!report)
        return res
          .status(404)
          .json({ success: false, message: "Report not found" });
      const messages = await Message.find({
        $or: [
          { from, to },
          { from: to, to: from },
        ],
      })
        .sort({ createdAt: -1 })
        .limit(100)
        .select("from to text createdAt fileUrl fileType status")
        .lean();
      await audit(
        req,
        "sensitive_content_access",
        "conversation",
        `${from}:${to}`,
        `report ${reportId}`,
      );
      res.json({
        success: true,
        data: { report: { _id: report._id, reason: report.reason }, messages },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// GET /admin/investigate/group-messages?groupId= — same audit gate for groups
router.get(
  "/admin/investigate/group-messages",
  requirePermission("messages.investigate"),
  async (req, res) => {
    try {
      if (!isValidObjectId(req.query.groupId))
        return res
          .status(400)
          .json({ success: false, message: "groupId required" });
      const { reportId } = req.query;
      if (!reportId || !isValidObjectId(reportId))
        return res
          .status(400)
          .json({ success: false, message: "reportId required" });
      const messages = await GroupMessage.find({
        group: req.query.groupId,
        deletedAt: null,
      })
        .sort({ createdAt: -1 })
        .limit(100)
        .select("sender text type createdAt attachments")
        .populate("sender", "name username PhoneNumber")
        .lean();
      await audit(
        req,
        "sensitive_content_access",
        "group",
        req.query.groupId,
        `report ${reportId}`,
      );
      res.json({ success: true, data: messages });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

/* ============================ PLATFORM SETTINGS ============================ */

// GET /admin/settings
router.get(
  "/admin/settings",
  requirePermission("settings.manage"),
  async (req, res) => {
    try {
      res.json({ success: true, data: await PlatformSetting.get() });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// PUT /admin/settings — validated update
router.put(
  "/admin/settings",
  requirePermission("settings.manage"),
  async (req, res) => {
    try {
      if (req.adminRole !== "super_admin")
        return res
          .status(403)
          .json({
            success: false,
            message: "Only a Super Admin can change platform settings",
          });
      const body = req.body || {};
      const update = {};

      const setIf = (section, key, value, valid) => {
        if (value === undefined) return;
        if (valid.includes(typeof value)) update[`${section}.${key}`] = value;
      };

      if (body.account) {
        setIf(
          "account",
          "registrationsEnabled",
          body.account.registrationsEnabled,
          ["boolean"],
        );
        setIf(
          "account",
          "requireVerifiedAccounts",
          body.account.requireVerifiedAccounts,
          ["boolean"],
        );
        setIf(
          "account",
          "defaultPrivateAccounts",
          body.account.defaultPrivateAccounts,
          ["boolean"],
        );
      }
      if (body.messaging) {
        if (Array.isArray(body.messaging.allowedAttachmentTypes)) {
          const allowed = ["image", "video", "audio", "document"];
          const types = body.messaging.allowedAttachmentTypes.filter((t) =>
            allowed.includes(t),
          );
          if (types.length) update["messaging.allowedAttachmentTypes"] = types;
        }
        setIf(
          "messaging",
          "maxAttachmentSizeMb",
          Math.max(
            1,
            Math.min(200, Number(body.messaging.maxAttachmentSizeMb) || 0),
          ),
          ["number"],
        );
        setIf(
          "messaging",
          "spamProtectionEnabled",
          body.messaging.spamProtectionEnabled,
          ["boolean"],
        );
        setIf(
          "messaging",
          "messagesPerMinute",
          Math.max(
            0,
            Math.min(600, Number(body.messaging.messagesPerMinute) || 0),
          ),
          ["number"],
        );
        setIf(
          "messaging",
          "maxMessageLength",
          Math.max(
            1,
            Math.min(100000, Number(body.messaging.maxMessageLength) || 0),
          ),
          ["number"],
        );
      }
      if (body.groups) {
        setIf("groups", "creationEnabled", body.groups.creationEnabled, [
          "boolean",
        ]);
        setIf(
          "groups",
          "maxGroupsPerUser",
          Math.max(1, Math.min(500, Number(body.groups.maxGroupsPerUser) || 0)),
          ["number"],
        );
        setIf(
          "groups",
          "maxMembersPerGroup",
          Math.max(
            2,
            Math.min(100000, Number(body.groups.maxMembersPerGroup) || 0),
          ),
          ["number"],
        );
        setIf("groups", "invitationsEnabled", body.groups.invitationsEnabled, [
          "boolean",
        ]);
      }
      if (body.notifications) {
        setIf(
          "notifications",
          "maintenanceNotice",
          String(body.notifications.maintenanceNotice || "").slice(0, 500),
          ["string"],
        );
        setIf(
          "notifications",
          "maintenanceNoticeEnabled",
          body.notifications.maintenanceNoticeEnabled,
          ["boolean"],
        );
      }
      if (body.application) {
        setIf(
          "application",
          "maintenanceMode",
          body.application.maintenanceMode,
          ["boolean"],
        );
        setIf(
          "application",
          "maintenanceMessage",
          String(body.application.maintenanceMessage || "").slice(0, 500),
          ["string"],
        );
        if (
          body.application.features &&
          typeof body.application.features === "object"
        ) {
          for (const k of ["videos", "groups", "inquiries"]) {
            if (typeof body.application.features[k] === "boolean")
              update[`application.features.${k}`] =
                body.application.features[k];
          }
        }
      }

      if (!Object.keys(update).length)
        return res
          .status(400)
          .json({ success: false, message: "No valid settings supplied" });

      const settings = await PlatformSetting.findOneAndUpdate(
        { key: "global" },
        { $set: update, updatedBy: req.userId },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      ).lean();
      await audit(
        req,
        "settings_change",
        "platform_setting",
        "global",
        JSON.stringify(update).slice(0, 500),
      );
      res.json({ success: true, data: settings });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// GET /admin/settings/public — read-only snapshot for client feature gating
router.get("/admin/settings/public", async (req, res) => {
  try {
    const s = await PlatformSetting.get();
    res.json({
      success: true,
      data: {
        registrationsEnabled: s.account?.registrationsEnabled ?? true,
        maintenanceMode: s.application?.maintenanceMode ?? false,
        maintenanceMessage: s.application?.maintenanceMessage ?? "",
        features: s.application?.features ?? {},
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

/* ============================ ANNOUNCEMENTS ============================ */

// POST /admin/announcements — create + optionally push to eligible users
router.post(
  "/admin/announcements",
  requirePermission("announcements.manage"),
  async (req, res) => {
    try {
      const { title, body, audience, sendPush } = req.body;
      if (!title || !body)
        return res
          .status(400)
          .json({ success: false, message: "title and body required" });
      if (
        audience &&
        !["all", "active", "suspended", "admins"].includes(audience)
      )
        return res
          .status(400)
          .json({ success: false, message: "Invalid audience" });
      const announcement = await Announcement.create({
        title: String(title).slice(0, 120),
        body: String(body).slice(0, 2000),
        audience: audience || "all",
        sendPush: !!sendPush,
        createdBy: req.userId,
      });
      let delivered = 0;
      if (sendPush) {
        const filter =
          announcement.audience === "admins"
            ? { $or: [{ adminRole: { $ne: null } }, { role: "admin" }] }
            : announcement.audience === "active"
              ? { status: "active" }
              : {};
        const users = await User.find(filter)
          .select("expoPushToken expoPushTokens")
          .lean();
        const tokens = [
          ...new Set(users.flatMap((u) => collectExpoPushTokens(u))),
        ];
        for (let i = 0; i < tokens.length; i += 500) {
          const r = await sendPushNotification(
            tokens.slice(i, i + 500),
            title,
            body,
            { type: "announcement" },
          );
          delivered += r.accepted || 0;
        }
        announcement.deliveredCount = delivered;
        announcement.deliveredAt = new Date();
        await announcement.save();
      }
      await audit(
        req,
        "announcement_created",
        "announcement",
        announcement._id,
        title,
      );
      res.status(201).json({ success: true, data: announcement, delivered });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// GET /admin/announcements
router.get(
  "/admin/announcements",
  requirePermission("announcements.manage"),
  async (req, res) => {
    try {
      const items = await Announcement.find()
        .sort({ createdAt: -1 })
        .limit(50)
        .populate("createdBy", "name")
        .lean();
      res.json({ success: true, data: items });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

/* ============================ AUDIT LOGS (search/filter) ============================ */

// GET /admin/audit-search?action=&admin=&from=&to=
router.get(
  "/admin/audit-search",
  requirePermission("audit_logs.view"),
  async (req, res) => {
    try {
      const { action, admin, from, to } = req.query;
      const cursor = req.query.cursor;
      const limit = 50;
      const filter = {};
      if (action) filter.action = action;
      if (admin && isValidObjectId(admin))
        filter.admin = new mongoose.Types.ObjectId(admin);
      if (from || to) {
        filter.createdAt = {};
        if (from) filter.createdAt.$gte = new Date(from);
        if (to) filter.createdAt.$lte = new Date(to);
      }
      if (cursor) filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
      const logs = await AuditLog.find(filter)
        .sort({ _id: -1 })
        .limit(limit + 1)
        .populate("admin", "name PhoneNumber adminRole")
        .lean();
      const hasMore = logs.length > limit;
      const items = hasMore ? logs.slice(0, limit) : logs;
      const nextCursor = hasMore
        ? items[items.length - 1]._id.toString()
        : null;
      res.json({ success: true, data: items, nextCursor });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

/* ============================ ANALYTICS ============================ */

// GET /admin/analytics — DAU/WAU/MAU, messaging, groups, report trends
router.get(
  "/admin/analytics",
  requirePermission("analytics.view"),
  async (req, res) => {
    try {
      const now = new Date();
      const [dau, wau, mau, activeToday, totals] = await Promise.all([
        User.countDocuments({ online: true }),
        User.countDocuments({
          lastSeen: { $gte: new Date(now - 7 * 86400000) },
        }),
        User.countDocuments({
          lastSeen: { $gte: new Date(now - 30 * 86400000) },
        }),
        User.countDocuments({ createdAt: { $gte: new Date(now - 86400000) } }),
        Promise.all([
          Message.countDocuments(),
          GroupMessage.countDocuments(),
          Group.countDocuments(),
        ]),
      ]);
      const days = Number(req.query.days) || 30;
      const start = new Date(now - days * 86400000);

      const [msgTrend, groupTrend, reportTrend, statusCounts] =
        await Promise.all([
          Message.aggregate([
            { $match: { createdAt: { $gte: start } } },
            {
              $group: {
                _id: {
                  $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
                },
                count: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
          ]),
          Group.aggregate([
            { $match: { createdAt: { $gte: start } } },
            {
              $group: {
                _id: {
                  $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
                },
                count: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
          ]),
          Report.aggregate([
            { $match: { createdAt: { $gte: start } } },
            {
              $group: {
                _id: {
                  $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
                },
                count: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
          ]),
          User.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
        ]);

      res.json({
        success: true,
        data: {
          active: { dau, wau, mau },
          newUsersToday: activeToday,
          totals: {
            privateMessages: totals[0],
            groupMessages: totals[1],
            groups: totals[2],
          },
          accountStatus: statusCounts,
          trends: {
            messages: msgTrend,
            groups: groupTrend,
            reports: reportTrend,
          },
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

/* ============================ SECURITY MONITORING ============================ */

// GET /admin/security — failed logins, recent sensitive access, suspicious activity
router.get(
  "/admin/security",
  requirePermission("security.view"),
  async (req, res) => {
    try {
      const since = new Date(Date.now() - 7 * 86400000);
      const [failedLogins, sensitiveAccess, recentActions, failedLoginUsers] =
        await Promise.all([
          AuditLog.countDocuments({
            action: "admin_login_failed",
            createdAt: { $gte: since },
          }),
          AuditLog.countDocuments({
            action: "sensitive_content_access",
            createdAt: { $gte: since },
          }),
          AuditLog.find()
            .sort({ createdAt: -1 })
            .limit(25)
            .populate("admin", "name adminRole")
            .lean(),
          User.find({ adminRole: { $ne: null } })
            .select("name PhoneNumber loginHistory lastLoginAt")
            .lean(),
        ]);
      const adminFailedLogins = failedLoginUsers
        .map((u) => ({
          name: u.name,
          PhoneNumber: u.PhoneNumber,
          lastLoginAt: u.lastLoginAt,
          failures: (u.loginHistory || []).filter((l) => !l.success).length,
        }))
        .filter((u) => u.failures > 0)
        .sort((a, b) => b.failures - a.failures)
        .slice(0, 10);
      res.json({
        success: true,
        data: {
          last7Days: { failedLogins, sensitiveAccess },
          adminFailedLogins,
          recentActions,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

module.exports = router;
