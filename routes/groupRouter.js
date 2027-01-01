const express = require("express");
const auth = require("../middleware/auth");
const rateLimit = require("../middleware/rateLimit");
const {
  GroupServiceError,
  createGroup,
  listGroups,
  getGroupDetails,
  updateGroupInfo,
  updateGroupSettings,
  addMembers,
  removeMember,
  leaveGroup,
  promoteAdmin,
  demoteAdmin,
  transferOwnership,
  deleteGroup,
  updateMembership,
  createInvitation,
  listInvitations,
  revokeInvitation,
  previewInvitation,
  joinByInvitation,
  listJoinRequests,
  approveJoinRequest,
  rejectJoinRequest,
  isValidObjectId,
} = require("../services/groupService");
const {
  createGroupSystemMessage,
  revokeUserFromGroup,
} = require("../services/groupSocketService");
const {
  createGroupUploadMiddleware,
  authorizeGroupAttachmentUpload,
  authorizeGroupPictureUpload,
  uploadGroupAttachment,
  uploadGroupPicture,
  getGroupAttachmentDownload,
  getGroupAttachmentPreview,
} = require("../controllers/groupMediaController");

const router = express.Router();
const groupLimiter = rateLimit(60 * 1000, 60);
const groupWriteLimiter = rateLimit(60 * 1000, 30);
const invitationLimiter = rateLimit(60 * 1000, 20);

const sendError = (res, error) => {
  if (error instanceof GroupServiceError) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }
  if (error?.code === 11000) {
    return res.status(409).json({
      success: false,
      code: "DUPLICATE_REQUEST",
      message: "This request already exists",
    });
  }
  console.error("Group route error:", error);
  return res.status(500).json({ success: false, message: "Server error" });
};

const requireGroupId = (req, res, next) => {
  if (!isValidObjectId(req.params.groupId)) {
    return res.status(400).json({ success: false, message: "Invalid group ID" });
  }
  next();
};

const parseMemberIds = (body = {}) => {
  if (body.memberIds === undefined) return [];
  if (!Array.isArray(body.memberIds)) {
    throw new GroupServiceError(400, "memberIds must be an array", "INVALID_MEMBERS");
  }
  return body.memberIds;
};

const safeSystemEvent = async (req, payload) => {
  const io = req.app.get("io");
  if (!io) return;
  try {
    await createGroupSystemMessage({ io, ...payload });
  } catch (error) {
    console.error("Group system event error:", error);
  }
};

router.post("/groups", auth, groupWriteLimiter, async (req, res) => {
  try {
    const group = await createGroup({
      userId: req.userId,
      name: req.body?.name,
      description: req.body?.description,
      picture: req.body?.picture,
      memberIds: parseMemberIds(req.body),
    });
    await safeSystemEvent(req, {
      groupId: group._id,
      actorId: req.userId,
      eventType: "group_created",
      targetId: req.userId,
      text: "A group was created",
    });
    return res.status(201).json({ success: true, group });
  } catch (error) {
    return sendError(res, error);
  }
});

// Compatibility alias for clients following the originally proposed endpoint.
router.post("/groups/create", auth, groupWriteLimiter, async (req, res) => {
  try {
    const group = await createGroup({
      userId: req.userId,
      name: req.body?.name,
      description: req.body?.description,
      picture: req.body?.picture,
      memberIds: parseMemberIds(req.body),
    });
    await safeSystemEvent(req, {
      groupId: group._id,
      actorId: req.userId,
      eventType: "group_created",
      targetId: req.userId,
      text: "A group was created",
    });
    return res.status(201).json({ success: true, group });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get("/groups", auth, groupLimiter, async (req, res) => {
  try {
    const groups = await listGroups(req.userId);
    return res.json({ success: true, groups });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get("/groups/invitations/:token", auth, invitationLimiter, async (req, res) => {
  try {
    const preview = await previewInvitation(req.params.token);
    return res.json({ success: true, ...preview });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/groups/join/:token", auth, invitationLimiter, async (req, res) => {
  try {
    const result = await joinByInvitation(req.params.token, req.userId);
    return res.status(result.pending ? 202 : 200).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get("/groups/:groupId", auth, groupLimiter, requireGroupId, async (req, res) => {
  try {
    const group = await getGroupDetails(req.params.groupId, req.userId);
    return res.json({ success: true, group });
  } catch (error) {
    return sendError(res, error);
  }
});

router.patch("/groups/:groupId", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const patch = req.body || {};
    const group = await updateGroupInfo(req.params.groupId, req.userId, patch);
    const infoEvents = [
      ["name", "group_name_changed", "The group name was changed"],
      ["picture", "group_picture_changed", "The group picture was changed"],
      ["description", "group_description_changed", "The group description was changed"],
    ];
    for (const [field, eventType, text] of infoEvents) {
      if (patch[field] !== undefined) {
        await safeSystemEvent(req, {
          groupId: group._id,
          actorId: req.userId,
          eventType,
          text,
        });
      }
    }
    return res.json({ success: true, group });
  } catch (error) {
    return sendError(res, error);
  }
});

router.patch("/groups/:groupId/settings", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const settings = req.body?.settings || req.body || {};
    const group = await updateGroupSettings(req.params.groupId, req.userId, settings);
    await safeSystemEvent(req, {
      groupId: group._id,
      actorId: req.userId,
      eventType: "group_permissions_changed",
      text: "Group permissions were changed",
      metadata: { settings: Object.keys(settings) },
    });
    return res.json({ success: true, group });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get("/groups/:groupId/members", auth, groupLimiter, requireGroupId, async (req, res) => {
  try {
    const group = await getGroupDetails(req.params.groupId, req.userId);
    return res.json({ success: true, members: group.members || [], memberCount: group.memberCount });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/groups/:groupId/members", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await addMembers(req.params.groupId, req.userId, parseMemberIds(req.body));
    for (const targetId of result.addedUserIds || []) {
      await safeSystemEvent(req, {
        groupId: result.groupId,
        actorId: req.userId,
        eventType: "member_joined",
        targetId,
        text: "A member joined the group",
      });
    }
    return res.status(201).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.delete("/groups/:groupId/members/:userId", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await removeMember(req.params.groupId, req.userId, req.params.userId);
    await safeSystemEvent(req, {
      groupId: result.groupId,
      actorId: req.userId,
      eventType: "member_removed",
      targetId: result.removedUserId,
      text: "A member was removed from the group",
    });
    revokeUserFromGroup(result.removedUserId, result.groupId, "removed");
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/groups/:groupId/leave", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await leaveGroup(req.params.groupId, req.userId);
    await safeSystemEvent(req, {
      groupId: result.groupId,
      actorId: req.userId,
      eventType: "member_left",
      targetId: req.userId,
      text: "A member left the group",
    });
    revokeUserFromGroup(req.userId, result.groupId, "left");
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/groups/:groupId/admins", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await promoteAdmin(req.params.groupId, req.userId, req.body?.userId);
    await safeSystemEvent(req, {
      groupId: result.groupId,
      actorId: req.userId,
      eventType: "admin_promoted",
      targetId: result.userId,
      text: "A member became an administrator",
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.delete("/groups/:groupId/admins/:userId", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await demoteAdmin(req.params.groupId, req.userId, req.params.userId);
    await safeSystemEvent(req, {
      groupId: result.groupId,
      actorId: req.userId,
      eventType: "admin_demoted",
      targetId: result.userId,
      text: "An administrator role was removed",
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/groups/:groupId/invitations", auth, invitationLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await createInvitation(req.params.groupId, req.userId, {
      expiresAt: req.body?.expiresAt,
      maxUses: req.body?.maxUses,
    });
    return res.status(result.existing ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get("/groups/:groupId/invitations", auth, groupLimiter, requireGroupId, async (req, res) => {
  try {
    const invitations = await listInvitations(req.params.groupId, req.userId);
    return res.json({ success: true, invitations });
  } catch (error) {
    return sendError(res, error);
  }
});

router.delete("/groups/:groupId/invitations/:invitationId", auth, invitationLimiter, requireGroupId, async (req, res) => {
  try {
    const invitation = await revokeInvitation(
      req.params.groupId,
      req.userId,
      req.params.invitationId,
    );
    return res.json({ success: true, invitation });
  } catch (error) {
    return sendError(res, error);
  }
});

router.patch("/groups/:groupId/membership", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const group = await updateMembership(req.params.groupId, req.userId, req.body || {});
    return res.json({ success: true, group });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/groups/:groupId/owner", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await transferOwnership(req.params.groupId, req.userId, req.body?.userId);
    await safeSystemEvent(req, {
      groupId: result.groupId,
      actorId: req.userId,
      eventType: "admin_promoted",
      targetId: result.newOwnerId,
      text: "A new group owner was assigned",
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.delete("/groups/:groupId", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await deleteGroup(req.params.groupId, req.userId);
    const io = req.app.get("io");
    if (io) {
      io.to(`group:${String(result.groupId)}`).emit("group:closed", {
        groupId: String(result.groupId),
      });
      for (const memberId of result.memberIds || []) {
        revokeUserFromGroup(memberId, result.groupId, "group_closed");
      }
    }
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post(
  "/groups/:groupId/attachments",
  auth,
  groupWriteLimiter,
  requireGroupId,
  authorizeGroupAttachmentUpload,
  createGroupUploadMiddleware("file"),
  uploadGroupAttachment,
);

router.post(
  "/groups/:groupId/picture",
  auth,
  groupWriteLimiter,
  requireGroupId,
  authorizeGroupPictureUpload,
  createGroupUploadMiddleware("file"),
  uploadGroupPicture,
);

router.get(
  "/groups/:groupId/messages/:messageId/attachments/:attachmentIndex/download",
  auth,
  groupLimiter,
  requireGroupId,
  getGroupAttachmentDownload,
);

router.get(
  "/groups/:groupId/messages/:messageId/attachments/:attachmentIndex/preview",
  auth,
  groupLimiter,
  requireGroupId,
  getGroupAttachmentPreview,
);

router.get("/groups/:groupId/requests", auth, groupLimiter, requireGroupId, async (req, res) => {
  try {
    const requests = await listJoinRequests(req.params.groupId, req.userId);
    return res.json({ success: true, requests });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/groups/:groupId/requests/:requestId/approve", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await approveJoinRequest(req.params.groupId, req.userId, req.params.requestId);
    if (result.member?.userId) {
      await safeSystemEvent(req, {
        groupId: req.params.groupId,
        actorId: req.userId,
        eventType: "member_joined",
        targetId: result.member.userId,
        text: "A member joined the group",
      });
    }
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/groups/:groupId/requests/:requestId/reject", auth, groupWriteLimiter, requireGroupId, async (req, res) => {
  try {
    const result = await rejectJoinRequest(req.params.groupId, req.userId, req.params.requestId);
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
});

module.exports = router;
