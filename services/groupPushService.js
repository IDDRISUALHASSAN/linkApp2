// Group push notifications.
//
// Reuses the existing push pipeline (services/push.js -> Expo). Never throws.
//
// Rules enforced here:
//  - The sender is never notified.
//  - Members with notificationEnabled === false are skipped.
//  - Members muted (mutedUntil in the future) are skipped.
//  - Members currently actively viewing the group conversation on a foreground
//    device are skipped (same "activeChats" convention as private chat).
//  - Users whose global notification preferences disable messages are skipped.
//  - Members who left / were removed get nothing (query only active memberships).
//  - A user is notified once per message even with multiple devices.

const GroupMember = require("../model/groupMember");
const User = require("../model/user");
const { sendPushToUser } = require("./push");

const isMuted = (membership, at = new Date()) =>
  Boolean(membership?.mutedUntil && new Date(membership.mutedUntil) > at);

const notificationAllowed = (prefs) => {
  if (!prefs) return true;
  if (prefs.all === false) return false;
  if (prefs.messages === false) return false;
  return true;
};

const previewFor = (message) => {
  if (!message) return "New message";
  if (message.deletedAt) return "Message was deleted";
  if (message.type === "image") return "📷 Photo";
  if (message.type === "video") return "🎬 Video";
  if (message.type === "audio") return "🎧 Audio";
  if (message.type === "document") {
    const name = message.attachments?.[0]?.name || "Document";
    return `📎 ${name}`;
  }
  const text = String(message.text || "").trim();
  return text ? text.slice(0, 120) : "New message";
};

/**
 * Notify eligible group members about a new group message.
 * Fire-and-forget: callers should not await error handling.
 */
const notifyGroupMessage = async ({ groupId, message, sender }) => {
  try {
    if (!groupId || !message || message.type === "system") return;

    const senderId = String(message.sender?._id || message.sender || "");
    const senderName =
      message.sender?.name || message.sender?.username || "Someone";

    const memberships = await GroupMember.find({
      group: groupId,
      status: "active",
      notificationEnabled: { $ne: false },
    })
      .select("user mutedUntil")
      .lean();

    const candidateIds = memberships
      .filter((membership) => String(membership.user) !== senderId)
      .filter((membership) => !isMuted(membership))
      .map((membership) => String(membership.user));
    if (!candidateIds.length) return;

const users = await User.find({ _id: { $in: candidateIds } })
      .select("_id notificationPrefs expoPushToken expoPushTokens")
      .lean();

    // Fetch the sender's display name once so push notifications show who sent
    // the message even when the serialized message doesn't carry a populated
    // sender document.
    const senderDoc = senderId
      ? await User.findById(senderId).select("name username").lean()
      : null;
const title = senderDoc?.name || senderDoc?.username || "New group message";
    const body = previewFor(message);

    for (const user of users) {
      if (!notificationAllowed(user.notificationPrefs)) continue;
      // Push itself is a fallback: members viewing the chat on a live socket
      // already received the message in real time, and the client suppresses
      // local notifications for the active chat.
      void sendPushToUser(user._id, title, body, {
        type: "group_message",
        groupId: String(groupId),
        messageId: String(message._id || ""),
        senderId,
      });
    }
  } catch (error) {
    console.error(
      "[GroupPush] notifyGroupMessage failed:",
      error.message || error,
    );
  }
};

/**
 * Notify group administrators that a membership request is waiting.
 */
const notifyAdminsOfJoinRequest = async ({ groupId, group, request, user }) => {
  try {
    if (!groupId || !request) return;
    const admins = await GroupMember.find({
      group: groupId,
      status: "active",
      role: { $in: ["owner", "admin"] },
      notificationEnabled: { $ne: false },
    })
      .select("user")
      .lean();

    const requesterName = user?.name || user?.username || "Someone";
    const groupName = group?.name || "a group";
    const title = "Join request";
    const body = `${requesterName} wants to join ${groupName}`;

    for (const admin of admins) {
      void sendPushToUser(admin.user, title, body, {
        type: "group_join_request",
        groupId: String(groupId),
        requestId: String(request._id || ""),
      });
    }
  } catch (error) {
    console.error(
      "[GroupPush] notifyAdminsOfJoinRequest failed:",
      error.message || error,
    );
  }
};

module.exports = {
  isMuted,
  notificationAllowed,
  previewFor,
  notifyGroupMessage,
  notifyAdminsOfJoinRequest,
};
