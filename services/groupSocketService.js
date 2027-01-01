const crypto = require("crypto");
const mongoose = require("mongoose");
const GroupMessage = require("../model/groupMessage");
const Group = require("../model/group");
const {
  GroupServiceError,
  requireGroupContext,
  leaveGroup,
} = require("./groupService");
const { notifyGroupMessage } = require("./groupPushService");

const MAX_HISTORY_LIMIT = 100;
const activeSockets = new Map();
const MAX_MESSAGE_LENGTH = 10000;
const GROUP_ATTACHMENT_PREFIX = "linkapp/groups/";
const ATTACHMENT_TYPES = new Set(["image", "video", "audio", "document"]);
const ALLOWED_REACTIONS = ["❤️", "😂", "😮", "😢", "🙏"];
const socketIdsByUser = new Map();

const groupRoom = (groupId) => `group:${String(groupId)}`;
const userRoom = (userId) => `member:${String(userId)}`;

const asId = (value) => String(value);
const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(value);

const serviceError = (statusCode, message, code) =>
  new GroupServiceError(statusCode, message, code);

const normalizeClientId = (value) => {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 120);
};

const normalizeText = (value) =>
  typeof value === "string" ? value.trim().slice(0, MAX_MESSAGE_LENGTH) : "";

const serializeMessage = (message) => {
  if (!message) return null;
  const value = message.toObject ? message.toObject() : message;
  return {
    ...value,
    _id: value._id,
    group: value.group,
    sender: value.sender,
    replyTo: value.replyTo || null,
    attachments: Array.isArray(value.attachments) ? value.attachments : [],
    reactions: Array.isArray(value.reactions) ? value.reactions : [],
    readBy: Array.isArray(value.readBy) ? value.readBy : [],
  };
};

const loadMessage = async (messageId) =>
  GroupMessage.findById(messageId)
    .populate("sender", "_id name username profilePic online lastSeen")
    .populate("replyTo", "_id sender text type createdAt")
    .lean();

const loadMessageForGroup = async (groupId, messageId) => {
  if (!isValidObjectId(messageId)) {
    throw serviceError(400, "Invalid message ID", "INVALID_MESSAGE_ID");
  }
  const message = await GroupMessage.findOne({ _id: messageId, group: groupId });
  if (!message) throw serviceError(404, "Message not found", "MESSAGE_NOT_FOUND");
  return message;
};

const requireSendPermission = (group, membership) => {
  if (group.settings?.sendMessages === "admins" && membership.role === "member") {
    throw serviceError(403, "Only administrators can send messages in this group", "SEND_FORBIDDEN");
  }
};

const normalizeReplyTo = async (groupId, replyTo) => {
  if (replyTo === undefined || replyTo === null || replyTo === "") return null;
  if (!isValidObjectId(replyTo)) {
    throw serviceError(400, "Invalid reply message ID", "INVALID_REPLY");
  }
  const reply = await GroupMessage.findOne({ _id: replyTo, group: groupId, deletedAt: null })
    .select("_id")
    .lean();
  if (!reply) throw serviceError(400, "Reply message was not found in this group", "INVALID_REPLY");
  return reply._id;
};

const sendGroupMessage = async (groupId, userId, payload = {}) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireSendPermission(group, membership);

  const clientId = normalizeClientId(payload.clientId);
  if (!clientId) throw serviceError(400, "clientId is required", "CLIENT_ID_REQUIRED");
  const text = normalizeText(payload.text);
  const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  if (rawAttachments.length > 1) {
    throw serviceError(400, "Only one attachment per message is supported", "TOO_MANY_ATTACHMENTS");
  }
  const attachments = rawAttachments
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      url: typeof item.url === "string" ? item.url.trim().slice(0, 2048) : "",
      publicId: typeof item.publicId === "string" ? item.publicId.trim().slice(0, 512) : "",
      resourceType: typeof item.resourceType === "string" ? item.resourceType.trim().slice(0, 40) : "",
      mimeType: typeof item.mimeType === "string" ? item.mimeType.trim().slice(0, 160) : "",
      name: typeof item.name === "string" ? item.name.trim().slice(0, 255) : "",
      size: Number.isFinite(item.size) ? Math.max(0, Number(item.size)) : 0,
    }))
    .filter((item) => item.url);
  if (attachments.length !== rawAttachments.filter(Boolean).length) {
    throw serviceError(400, "Attachment data is invalid", "INVALID_ATTACHMENT");
  }
  const requestedType = typeof payload.type === "string" ? payload.type : attachments.length ? "media" : "text";
  const firstAttachment = attachments[0];
  const type = attachments.length
    ? (firstAttachment.mimeType.startsWith("video/")
      ? "video"
      : firstAttachment.mimeType.startsWith("audio/")
        ? "audio"
        : firstAttachment.mimeType.startsWith("image/")
          ? "image"
          : "document")
    : "text";
  if (!ATTACHMENT_TYPES.has(type) && type !== "text") {
    throw serviceError(400, "Unsupported attachment type", "MESSAGE_TYPE_UNAVAILABLE");
  }
  if (requestedType !== "media" && requestedType !== type && !(requestedType === "text" && type === "text")) {
    throw serviceError(400, "Message type does not match attachment", "MESSAGE_TYPE_UNAVAILABLE");
  }
  if (attachments.length) {
    const expectedPrefix = `${GROUP_ATTACHMENT_PREFIX}${String(group._id)}/`;
    const hasExternalAttachment = attachments.some(
      (attachment) => !attachment.publicId.startsWith(expectedPrefix),
    );
    if (hasExternalAttachment) {
      throw serviceError(403, "Attachment does not belong to this group", "ATTACHMENT_FORBIDDEN");
    }
  }
  if (!text && !attachments.length) {
    throw serviceError(400, "Message text or an attachment is required", "TEXT_REQUIRED");
  }

  const existing = await GroupMessage.findOne({ group: group._id, sender: userId, clientId });
  if (existing) {
    const saved = await loadMessage(existing._id);
    return { message: serializeMessage(saved || existing), duplicate: true };
  }

  const replyTo = await normalizeReplyTo(group._id, payload.replyTo);
  let message;
  try {
    message = await GroupMessage.create({
      group: group._id,
      sender: userId,
      clientId,
      text,
      type,
      attachments,
      replyTo,
    });
  } catch (error) {
    if (error?.code === 11000) {
      const duplicate = await GroupMessage.findOne({ group: group._id, sender: userId, clientId });
      const saved = duplicate ? await loadMessage(duplicate._id) : null;
      if (saved || duplicate) {
        return { message: serializeMessage(saved || duplicate), duplicate: true };
      }
    }
    throw error;
  }

  await Group.updateOne(
    { _id: group._id, status: "active" },
    { $set: { lastMessage: message._id, lastActivityAt: message.createdAt } },
  );
  const saved = await loadMessage(message._id);
  const serialized = serializeMessage(saved || message);
  void notifyGroupMessage({ groupId: group._id, message: serialized });
  return { message: serialized, duplicate: false };
};

const loadGroupHistory = async (groupId, userId, payload = {}) => {
  await requireGroupContext(groupId, userId);
  const requestedLimit = Number(payload.limit);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), MAX_HISTORY_LIMIT)
    : 50;
  const query = { group: groupId, deletedAt: null };
  if (payload.before) {
    const before = new Date(payload.before);
    if (Number.isNaN(before.getTime())) {
      throw serviceError(400, "Invalid history cursor", "INVALID_CURSOR");
    }
    query.createdAt = { $lt: before };
  }
  const messages = await GroupMessage.find(query)
    .sort({ createdAt: -1 })
    .limit(limit)
    .populate("sender", "_id name username profilePic online lastSeen")
    .populate("replyTo", "_id sender text type createdAt")
    .lean();
  return messages.reverse().map(serializeMessage);
};

const markGroupRead = async (groupId, userId, messageId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  const message = await loadMessageForGroup(group._id, messageId);
  const readAt = new Date();
  if (group.settings?.readReceipts !== false) {
    const existingRead = message.readBy.find((entry) => asId(entry.user) === asId(userId));
    if (existingRead) existingRead.readAt = readAt;
    else message.readBy.push({ user: userId, readAt });
  }
  await message.save();

  membership.lastReadMessage = message._id;
  await membership.save();
  return { messageId: message._id, userId, readAt, receiptsEnabled: group.settings?.readReceipts !== false };
};

const reactToGroupMessage = async (groupId, userId, messageId, emoji) => {
  await requireGroupContext(groupId, userId);
  if (!isValidObjectId(messageId)) throw serviceError(400, "Invalid message ID", "INVALID_MESSAGE_ID");
  if (emoji !== null && !ALLOWED_REACTIONS.includes(emoji)) {
    throw serviceError(400, "Reaction is not supported", "INVALID_REACTION");
  }
  const message = await loadMessageForGroup(groupId, messageId);
  message.reactions = message.reactions.filter((reaction) => asId(reaction.user) !== asId(userId));
  if (emoji) message.reactions.push({ user: userId, emoji });
  await message.save();
  return {
    messageId: message._id,
    reactions: message.reactions.map((reaction) => ({ userId: reaction.user, emoji: reaction.emoji })),
  };
};

const deleteGroupMessage = async (groupId, userId, messageId) => {
  const { membership } = await requireGroupContext(groupId, userId);
  const message = await loadMessageForGroup(groupId, messageId);
  const canDelete = asId(message.sender) === asId(userId) || membership.role === "admin" || membership.role === "owner";
  if (!canDelete) {
    throw serviceError(403, "You can only delete your own messages", "DELETE_FORBIDDEN");
  }
  if (message.deletedAt) return serializeMessage(message);
  message.deletedAt = new Date();
  message.deletedBy = userId;
  message.text = "";
  message.attachments = [];
  message.reactions = [];
  await message.save();
  return serializeMessage(message);
};

const createGroupSystemMessage = async ({
  io,
  groupId,
  actorId,
  eventType,
  targetId = null,
  text,
  metadata = {},
}) => {
  if (!io || !isValidObjectId(groupId) || !isValidObjectId(actorId)) return null;
  const message = await GroupMessage.create({
    group: groupId,
    sender: actorId,
    clientId: `system:${eventType}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`,
    text: normalizeText(text) || "Group activity",
    type: "system",
    systemEvent: { type: eventType, actor: actorId, target: targetId, metadata },
  });
  await Group.updateOne(
    { _id: groupId, status: "active" },
    { $set: { lastMessage: message._id, lastActivityAt: message.createdAt } },
  );
  const saved = await loadMessage(message._id);
  const payload = serializeMessage(saved || message);
  io.to(groupRoom(groupId)).emit("group:message:new", payload);
  return payload;
};

const registerSocket = (socket) => {
  const userId = asId(socket.data.userId);
  const sockets = socketIdsByUser.get(userId) || new Set();
  sockets.add(socket.id);
  socketIdsByUser.set(userId, sockets);
};

const unregisterSocket = (socket) => {
  const userId = asId(socket.data.userId);
  const sockets = socketIdsByUser.get(userId);
  sockets?.delete(socket.id);
  if (!sockets?.size) socketIdsByUser.delete(userId);
};

const revokeUserFromGroup = (userId, groupId, reason = "membership_changed") => {
  const sockets = socketIdsByUser.get(asId(userId));
  if (!sockets) return 0;
  let revoked = 0;
  for (const socketId of sockets) {
    const socket = activeSockets.get(socketId);
    if (!socket) continue;
    socket.leave(groupRoom(groupId));
    socket.data.groupRooms?.delete(asId(groupId));
    socket.emit("group:access:revoked", { groupId: asId(groupId), reason });
    revoked += 1;
  }
  return revoked;
};

const ackPayload = (ack, payload) => {
  if (typeof ack === "function") ack(payload);
};

const socketError = (socket, ack, error, clientId = null) => {
  const payload = {
    ok: false,
    code: error?.code || "GROUP_SOCKET_ERROR",
    message: error?.message || "Group action failed",
    ...(clientId ? { clientId } : {}),
  };
  ackPayload(ack, payload);
  socket.emit("group:error", payload);
};

const attachGroupSocketHandlers = (io) => {
  io.on("connection", (socket) => {
    registerSocket(socket);
    activeSockets.set(socket.id, socket);
    socket.data.groupRooms = new Set();

    socket.join(userRoom(socket.data.userId));

    socket.on("group:join", async (payload = {}, ack) => {
      try {
        const groupId = payload?.groupId;
        const { group, membership } = await requireGroupContext(groupId, socket.data.userId);
        socket.join(groupRoom(group._id));
        socket.data.groupRooms.add(asId(group._id));
        ackPayload(ack, { ok: true, groupId: group._id, role: membership.role });
      } catch (error) {
        socketError(socket, ack, error);
      }
    });

    socket.on("group:leave", async (payload = {}, ack) => {
      try {
        const groupId = payload?.groupId;
        const result = await leaveGroup(groupId, socket.data.userId);
        await createGroupSystemMessage({
          io,
          groupId,
          actorId: socket.data.userId,
          eventType: "member_left",
          targetId: socket.data.userId,
          text: "A member left the group",
        });
        revokeUserFromGroup(socket.data.userId, groupId, "left");
        socket.leave(groupRoom(groupId));
        socket.data.groupRooms.delete(asId(groupId));
        ackPayload(ack, { ok: true, ...result });
      } catch (error) {
        socketError(socket, ack, error);
      }
    });

    socket.on("group:history", async (payload = {}, ack) => {
      try {
        const messages = await loadGroupHistory(payload?.groupId, socket.data.userId, payload);
        ackPayload(ack, { ok: true, groupId: payload.groupId, messages });
      } catch (error) {
        socketError(socket, ack, error);
      }
    });

    socket.on("group:message:send", async (payload = {}, ack) => {
      const clientId = normalizeClientId(payload?.clientId) || null;
      try {
        const result = await sendGroupMessage(payload?.groupId, socket.data.userId, payload);
        if (!result.duplicate) {
          io.to(groupRoom(payload.groupId)).emit("group:message:new", result.message);
        }
        ackPayload(ack, {
          ok: true,
          groupId: payload.groupId,
          duplicate: result.duplicate,
          message: result.message,
        });
      } catch (error) {
        socketError(socket, ack, error, clientId);
      }
    });

    socket.on("group:typing", async (payload = {}, ack) => {
      try {
        const { group } = await requireGroupContext(payload?.groupId, socket.data.userId);
        io.to(groupRoom(group._id)).except(socket.id).emit("group:typing:update", {
          groupId: group._id,
          userId: socket.data.userId,
          isTyping: Boolean(payload?.isTyping),
        });
        ackPayload(ack, { ok: true });
      } catch (error) {
        socketError(socket, ack, error);
      }
    });

    socket.on("group:read", async (payload = {}, ack) => {
      try {
        const result = await markGroupRead(payload?.groupId, socket.data.userId, payload?.messageId);
        io.to(groupRoom(payload.groupId)).emit("group:read:update", result);
        ackPayload(ack, { ok: true, ...result });
      } catch (error) {
        socketError(socket, ack, error);
      }
    });

    socket.on("group:message:delete", async (payload = {}, ack) => {
      try {
        const message = await deleteGroupMessage(
          payload?.groupId,
          socket.data.userId,
          payload?.messageId,
        );
        io.to(groupRoom(payload.groupId)).emit("group:message:deleted", message);
        ackPayload(ack, { ok: true, message });
      } catch (error) {
        socketError(socket, ack, error);
      }
    });

    socket.on("group:message:reaction", async (payload = {}, ack) => {
      try {
        const result = await reactToGroupMessage(
          payload?.groupId,
          socket.data.userId,
          payload?.messageId,
          payload?.emoji ?? null,
        );
        io.to(groupRoom(payload.groupId)).emit("group:message:reaction:update", result);
        ackPayload(ack, { ok: true, ...result });
      } catch (error) {
        socketError(socket, ack, error);
      }
    });

    socket.on("disconnect", () => {
      unregisterSocket(socket);
      activeSockets.delete(socket.id);
    });
  });
};

module.exports = {
  ALLOWED_REACTIONS,
  groupRoom,
  userRoom,
  attachGroupSocketHandlers,
  createGroupSystemMessage,
  loadGroupHistory,
  markGroupRead,
  reactToGroupMessage,
  deleteGroupMessage,
  revokeUserFromGroup,
  sendGroupMessage,
};
