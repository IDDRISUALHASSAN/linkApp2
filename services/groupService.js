const crypto = require("crypto");
const mongoose = require("mongoose");
const Group = require("../model/group");
const GroupMember = require("../model/groupMember");
const GroupMessage = require("../model/groupMessage");
const GroupInvitation = require("../model/groupInvitation");
const GroupJoinRequest = require("../model/groupJoinRequest");
const User = require("../model/user");
const { notifyAdminsOfJoinRequest } = require("./groupPushService");

const ROLE_RANK = { member: 1, admin: 2, owner: 3 };
const MAX_INITIAL_MEMBERS = 100;
const MAX_GROUP_NAME_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 1000;
const MAX_INVITATION_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
const GROUP_INVITE_BASE_URL =
  process.env.GROUP_INVITE_BASE_URL || "https://linkapp.app/groups/join";
const INVITE_ENCRYPTION_KEY = crypto
  .createHash("sha256")
  .update(process.env.GROUP_INVITE_ENCRYPTION_KEY || process.env.JWT_SECRET || "linkapp-group-invitations")
  .digest();

const SETTING_VALUES = {
  editInfo: ["everyone", "admins"],
  sendMessages: ["everyone", "admins"],
  addMembers: ["everyone", "admins"],
  forwardingPolicy: ["allowed", "warn", "disabled"],
};
const BOOLEAN_SETTINGS = [
  "approveNewMembers",
  "invitationsEnabled",
  "readReceipts",
];

class GroupServiceError extends Error {
  constructor(statusCode, message, code = "GROUP_ERROR") {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const asId = (value) => String(value);
const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(value);
const now = () => new Date();

const normalizeGroupName = (value) =>
  typeof value === "string" ? value.trim().slice(0, MAX_GROUP_NAME_LENGTH) : "";

const normalizeDescription = (value) =>
  typeof value === "string" ? value.trim().slice(0, MAX_DESCRIPTION_LENGTH) : "";

const normalizePicture = (picture) => {
  if (typeof picture === "string") return { url: picture.trim().slice(0, 2048) };
  if (!picture || typeof picture !== "object") return {};
  return {
    url: typeof picture.url === "string" ? picture.url.trim().slice(0, 2048) : "",
    publicId:
      typeof picture.publicId === "string" ? picture.publicId.trim().slice(0, 512) : "",
    resourceType:
      typeof picture.resourceType === "string"
        ? picture.resourceType.trim().slice(0, 40)
        : "image",
  };
};

const uniqueIds = (values) => {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
};

const ensureObjectIds = (values, label = "user IDs") => {
  const ids = uniqueIds(values);
  if (ids.some((id) => !isValidObjectId(id))) {
    throw new GroupServiceError(400, `Invalid ${label}`, "INVALID_ID");
  }
  return ids;
};

const activeMemberQuery = (groupId, userId) => ({
  group: groupId,
  user: userId,
  status: "active",
});

const requireGroup = async (groupId) => {
  if (!isValidObjectId(groupId)) {
    throw new GroupServiceError(400, "Invalid group ID", "INVALID_GROUP_ID");
  }
  const group = await Group.findOne({ _id: groupId, status: "active" });
  if (!group) throw new GroupServiceError(404, "Group not found", "GROUP_NOT_FOUND");
  return group;
};

const requireMembership = async (groupId, userId) => {
  const membership = await GroupMember.findOne(activeMemberQuery(groupId, userId));
  if (!membership) {
    throw new GroupServiceError(403, "You are not a member of this group", "NOT_A_MEMBER");
  }
  return membership;
};

const requireGroupContext = async (groupId, userId) => {
  const group = await requireGroup(groupId);
  const membership = await requireMembership(groupId, userId);
  return { group, membership };
};

const requireRole = (membership, minimumRole) => {
  if ((ROLE_RANK[membership.role] || 0) < (ROLE_RANK[minimumRole] || 0)) {
    throw new GroupServiceError(403, "You do not have permission for this action", "FORBIDDEN");
  }
};

const serializeUser = (user) => {
  if (!user) return null;
  return {
    _id: user._id,
    name: user.name || "",
    username: user.username || "",
    profilePic: user.profilePic || "",
    online: Boolean(user.online),
    lastSeen: user.lastSeen || null,
  };
};

const serializeMembership = (membership) => ({
  _id: membership._id,
  userId: membership.user?._id || membership.user,
  role: membership.role,
  status: membership.status,
  joinedAt: membership.joinedAt,
  leftAt: membership.leftAt || null,
  mutedUntil: membership.mutedUntil || null,
  notificationEnabled: membership.notificationEnabled !== false,
  user: serializeUser(membership.user),
});

const serializeGroup = (group, membership, members = null, unreadCount = null) => {
  const value = group.toObject ? group.toObject() : group;
  const serialized = {
    _id: value._id,
    name: value.name,
    description: value.description || "",
    picture: value.picture || { url: "", publicId: "", resourceType: "image" },
    owner: value.owner,
    createdBy: value.createdBy,
    status: value.status,
    settings: value.settings,
    memberCount: value.memberCount || 0,
    lastMessage: value.lastMessage || null,
    lastActivityAt: value.lastActivityAt || value.updatedAt,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
  if (membership) {
    serialized.membership = {
      role: membership.role,
      status: membership.status,
      joinedAt: membership.joinedAt,
      mutedUntil: membership.mutedUntil || null,
      notificationEnabled: membership.notificationEnabled !== false,
      lastReadMessage: membership.lastReadMessage || null,
    };
  }
  if (unreadCount !== null) serialized.unreadCount = unreadCount;
  if (members) serialized.members = members.map(serializeMembership);
  return serialized;
};

const serializeInvitation = (invitation, includeToken = false, rawToken = null) => ({
  _id: invitation._id,
  group: invitation.group,
  createdBy: invitation.createdBy,
  expiresAt: invitation.expiresAt || null,
  maxUses: invitation.maxUses ?? null,
  uses: invitation.uses || 0,
  active: invitation.active === true,
  tokenAvailable: Boolean(includeToken && rawToken && invitation.active === true),
  revokedAt: invitation.revokedAt || null,
  createdAt: invitation.createdAt,
  ...(includeToken && rawToken && invitation.active === true
    ? {
        token: rawToken,
        inviteUrl: `${GROUP_INVITE_BASE_URL.replace(/\/$/, "")}/${rawToken}`,
      }
    : {}),
});

const encryptInvitationToken = (rawToken) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", INVITE_ENCRYPTION_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(rawToken, "utf8"), cipher.final()]);
  return {
    tokenCiphertext: ciphertext.toString("base64url"),
    tokenIv: iv.toString("base64url"),
    tokenTag: cipher.getAuthTag().toString("base64url"),
  };
};

const decryptInvitationToken = (invitation) => {
  if (!invitation?.tokenCiphertext || !invitation?.tokenIv || !invitation?.tokenTag) return null;
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      INVITE_ENCRYPTION_KEY,
      Buffer.from(invitation.tokenIv, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(invitation.tokenTag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(invitation.tokenCiphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
};

const invitationFields = "+tokenCiphertext +tokenIv +tokenTag";

const getActiveInvitation = async (groupId) => {
  const invitation = await GroupInvitation.findOne({ group: groupId, active: true })
    .select(invitationFields)
    .sort({ createdAt: -1 });
  if (!invitation) return null;
  if (invitation.expiresAt && invitation.expiresAt <= now()) {
    await GroupInvitation.updateOne(
      { _id: invitation._id, active: true },
      { $set: { active: false, revokedAt: now() } },
    );
    return null;
  }
  return invitation;
};

const serializeJoinRequest = (request) => ({
  _id: request._id,
  group: request.group,
  user: serializeUser(request.user),
  invitation: request.invitation || null,
  status: request.status,
  requestedAt: request.requestedAt,
  resolvedAt: request.resolvedAt || null,
  resolvedBy: request.resolvedBy || null,
});

const syncMemberCount = async (groupId) => {
  const memberCount = await GroupMember.countDocuments({ group: groupId, status: "active" });
  await Group.updateOne({ _id: groupId }, { $set: { memberCount } });
  return memberCount;
};

const normalizeSettingsPatch = (patch) => {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new GroupServiceError(400, "Settings must be an object", "INVALID_SETTINGS");
  }
  const updates = {};
  for (const [key, values] of Object.entries(SETTING_VALUES)) {
    if (patch[key] !== undefined) {
      if (!values.includes(patch[key])) {
        throw new GroupServiceError(400, `Invalid ${key} setting`, "INVALID_SETTINGS");
      }
      updates[`settings.${key}`] = patch[key];
    }
  }
  for (const key of BOOLEAN_SETTINGS) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== "boolean") {
        throw new GroupServiceError(400, `Invalid ${key} setting`, "INVALID_SETTINGS");
      }
      updates[`settings.${key}`] = patch[key];
    }
  }
  if (patch.disappearingSeconds !== undefined) {
    const seconds = patch.disappearingSeconds;
    if (
      seconds !== null &&
      (!Number.isInteger(seconds) || seconds < 0 || seconds > 30 * 24 * 60 * 60)
    ) {
      throw new GroupServiceError(400, "Invalid disappearing message duration", "INVALID_SETTINGS");
    }
    updates["settings.disappearingSeconds"] = seconds;
  }
  if (Object.keys(updates).length === 0) {
    throw new GroupServiceError(400, "No valid settings to update", "INVALID_SETTINGS");
  }
  return updates;
};

const createGroup = async ({ userId, name, description, picture, memberIds = [] }) => {
  if (!isValidObjectId(userId)) {
    throw new GroupServiceError(401, "Authenticated user is invalid", "INVALID_USER_ID");
  }
  const normalizedName = normalizeGroupName(name);
  if (!normalizedName) throw new GroupServiceError(400, "Group name is required", "NAME_REQUIRED");

  const requestedMemberIds = ensureObjectIds(memberIds, "member IDs");
  if (requestedMemberIds.length > MAX_INITIAL_MEMBERS) {
    throw new GroupServiceError(400, `A group can start with at most ${MAX_INITIAL_MEMBERS} members`, "TOO_MANY_MEMBERS");
  }

  const creator = await User.findById(userId).select("_id status").lean();
  if (!creator || creator.status === "banned") {
    throw new GroupServiceError(403, "Your account cannot create a group", "ACCOUNT_RESTRICTED");
  }

  const allMemberIds = uniqueIds([userId, ...requestedMemberIds]);
  const validUsers = await User.find({ _id: { $in: allMemberIds }, status: { $ne: "banned" } })
    .select("_id")
    .lean();
  if (validUsers.length !== allMemberIds.length) {
    throw new GroupServiceError(400, "One or more selected users were not found", "USER_NOT_FOUND");
  }

  const group = await Group.create({
    name: normalizedName,
    description: normalizeDescription(description),
    picture: normalizePicture(picture),
    owner: userId,
    createdBy: userId,
    memberCount: allMemberIds.length,
    lastActivityAt: now(),
  });

  try {
    await GroupMember.insertMany(
      allMemberIds.map((id) => ({
        group: group._id,
        user: id,
        role: asId(id) === asId(userId) ? "owner" : "member",
        status: "active",
      })),
      { ordered: true },
    );
  } catch (error) {
    await Group.deleteOne({ _id: group._id });
    throw error;
  }

  const ownerMembership = await GroupMember.findOne(activeMemberQuery(group._id, userId));
  return serializeGroup(group, ownerMembership);
};

const countUnread = async (group, membership) => {
  if (!membership || !group?.lastMessage) return 0;
  const lastReadId = membership.lastReadMessage;
  if (!lastReadId) {
    // Never read: count everything since the member joined.
    const joinedAt = membership.joinedAt || membership.createdAt;
    const query = { group: group._id ?? group._id, deletedAt: null, type: { $ne: "system" } };
    if (group.lastMessage && joinedAt) {
      return GroupMessage.countDocuments({ ...query, createdAt: { $gt: new Date(joinedAt) } });
    }
    return 0;
  }
  const lastRead = await GroupMessage.findById(lastReadId).select("createdAt").lean();
  if (!lastRead) return 0;
  return GroupMessage.countDocuments({
    group: group._id ?? group._id,
    deletedAt: null,
    type: { $ne: "system" },
    createdAt: { $gt: lastRead.createdAt },
  });
};

const listGroups = async (userId) => {
  const memberships = await GroupMember.find({ user: userId, status: "active" })
    .populate("group")
    .sort({ updatedAt: -1 })
    .lean();
  const active = memberships.filter((membership) => membership.group?.status === "active");
  const withUnread = await Promise.all(
    active.map(async (membership) => ({
      membership,
      unreadCount: await countUnread(membership.group, membership),
    })),
  );
  return withUnread.map(({ membership, unreadCount }) =>
    serializeGroup(membership.group, membership, null, unreadCount),
  );
};

const getGroupDetails = async (groupId, userId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  const memberRows = await GroupMember.find({ group: group._id, status: "active" })
    .populate("user", "_id name username profilePic online lastSeen")
    .sort({ role: -1, joinedAt: 1 })
    .lean();
  return serializeGroup(group, membership, memberRows);
};

const updateGroupInfo = async (groupId, userId, patch = {}) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  if ((group.settings?.editInfo || "admins") === "admins") requireRole(membership, "admin");

  const updates = {};
  if (patch.name !== undefined) {
    const name = normalizeGroupName(patch.name);
    if (!name) throw new GroupServiceError(400, "Group name cannot be empty", "NAME_REQUIRED");
    updates.name = name;
  }
  if (patch.description !== undefined) updates.description = normalizeDescription(patch.description);
  if (patch.picture !== undefined) updates.picture = normalizePicture(patch.picture);
  if (Object.keys(updates).length === 0) {
    throw new GroupServiceError(400, "No valid group information to update", "INVALID_GROUP_INFO");
  }

  Object.assign(group, updates);
  await group.save();
  return serializeGroup(group, membership);
};

const updateGroupSettings = async (groupId, userId, patch) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "admin");
  const updates = normalizeSettingsPatch(patch);
  const updatedGroup = await Group.findOneAndUpdate(
    { _id: group._id, status: "active" },
    { $set: updates },
    { new: true, runValidators: true },
  );
  if (!updatedGroup) throw new GroupServiceError(404, "Group not found", "GROUP_NOT_FOUND");
  return serializeGroup(updatedGroup, membership);
};

const addMembers = async (groupId, userId, memberIds) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  if ((group.settings?.addMembers || "admins") === "admins") requireRole(membership, "admin");

  const ids = ensureObjectIds(memberIds, "member IDs");
  if (!ids.length) throw new GroupServiceError(400, "At least one member ID is required", "MEMBERS_REQUIRED");
  if (ids.length > MAX_INITIAL_MEMBERS) throw new GroupServiceError(400, "Too many members in one request", "TOO_MANY_MEMBERS");

  const users = await User.find({ _id: { $in: ids }, status: { $ne: "banned" } }).select("_id").lean();
  if (users.length !== ids.length) throw new GroupServiceError(400, "One or more users were not found", "USER_NOT_FOUND");

  const currentTime = now();
  let addedCount = 0;
  const addedUserIds = [];
  for (const targetId of ids) {
    if (asId(targetId) === asId(userId)) continue;
    const existing = await GroupMember.findOne({ group: group._id, user: targetId });
    if (existing?.status === "active" || existing?.status === "banned") continue;
    if (existing) {
      existing.status = "active";
      existing.role = "member";
      existing.joinedAt = currentTime;
      existing.leftAt = null;
      await existing.save();
    } else {
      await GroupMember.create({ group: group._id, user: targetId, role: "member", status: "active", joinedAt: currentTime });
    }
    addedCount += 1;
    addedUserIds.push(targetId);
  }

  const memberCount = await syncMemberCount(group._id);
  return { addedCount, addedUserIds, memberCount, groupId: group._id };
};

const removeMember = async (groupId, userId, targetUserId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  if (!isValidObjectId(targetUserId)) throw new GroupServiceError(400, "Invalid member ID", "INVALID_MEMBER_ID");
  const target = await GroupMember.findOne(activeMemberQuery(group._id, targetUserId));
  if (!target) throw new GroupServiceError(404, "Member not found", "MEMBER_NOT_FOUND");
  if (target.role === "owner") throw new GroupServiceError(409, "The owner must transfer ownership before leaving", "OWNER_PROTECTED");
  if (membership.role !== "owner" && (membership.role !== "admin" || target.role !== "member")) {
    throw new GroupServiceError(403, "You do not have permission to remove this member", "FORBIDDEN");
  }
  if (target.role === "admin") {
    const remainingAdmins = await GroupMember.countDocuments({
      group: group._id,
      status: "active",
      role: { $in: ["owner", "admin"] },
      user: { $ne: targetUserId },
    });
    if (remainingAdmins === 0) {
      throw new GroupServiceError(409, "Another administrator must remain in the group", "ADMIN_REQUIRED");
    }
  }

  target.status = "removed";
  target.leftAt = now();
  await target.save();
  const memberCount = await syncMemberCount(group._id);
  return { removedUserId: target.user, memberCount, groupId: group._id };
};

const leaveGroup = async (groupId, userId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  if (membership.role === "owner") {
    throw new GroupServiceError(409, "Transfer ownership before leaving the group", "OWNERSHIP_TRANSFER_REQUIRED");
  }
  if (membership.role === "admin") {
    const remainingAdmins = await GroupMember.countDocuments({
      group: group._id,
      status: "active",
      role: { $in: ["owner", "admin"] },
      user: { $ne: userId },
    });
    if (remainingAdmins === 0) {
      throw new GroupServiceError(409, "Another administrator must remain in the group", "ADMIN_REQUIRED");
    }
  }
  membership.status = "left";
  membership.leftAt = now();
  await membership.save();
  const memberCount = await syncMemberCount(group._id);
  return { memberCount, groupId: group._id };
};

const promoteAdmin = async (groupId, userId, targetUserId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "owner");
  if (!isValidObjectId(targetUserId)) throw new GroupServiceError(400, "Invalid member ID", "INVALID_MEMBER_ID");
  const target = await GroupMember.findOne(activeMemberQuery(group._id, targetUserId));
  if (!target) throw new GroupServiceError(404, "Member not found", "MEMBER_NOT_FOUND");
  if (target.role === "owner") throw new GroupServiceError(400, "The owner is already the highest role", "INVALID_ROLE_CHANGE");
  target.role = "admin";
  await target.save();
  return { groupId: group._id, userId: target.user, role: target.role };
};

const demoteAdmin = async (groupId, userId, targetUserId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "owner");
  if (!isValidObjectId(targetUserId)) throw new GroupServiceError(400, "Invalid member ID", "INVALID_MEMBER_ID");
  const target = await GroupMember.findOne(activeMemberQuery(group._id, targetUserId));
  if (!target) throw new GroupServiceError(404, "Member not found", "MEMBER_NOT_FOUND");
  if (target.role !== "admin") throw new GroupServiceError(400, "Member is not an administrator", "INVALID_ROLE_CHANGE");
  const remainingAdmins = await GroupMember.countDocuments({
    group: group._id,
    status: "active",
    role: { $in: ["owner", "admin"] },
    user: { $ne: targetUserId },
  });
  if (remainingAdmins === 0) {
    throw new GroupServiceError(409, "Another administrator must remain in the group", "ADMIN_REQUIRED");
  }
  target.role = "member";
  await target.save();
  return { groupId: group._id, userId: target.user, role: target.role };
};

const invitationAvailability = (groupId, invitationId, at = now()) => ({
  _id: invitationId,
  group: groupId,
  active: true,
  $and: [
    { $or: [{ expiresAt: null }, { expiresAt: { $gt: at } }] },
    { $or: [{ maxUses: null }, { $expr: { $lt: ["$uses", "$maxUses"] } }] },
  ],
});

const hashInvitationToken = (token) =>
  crypto.createHash("sha256").update(String(token)).digest("hex");

const getInvitationForJoin = async (rawToken) => {
  if (typeof rawToken !== "string" || rawToken.length < 32 || rawToken.length > 256) {
    throw new GroupServiceError(404, "Invitation link is invalid or expired", "INVITATION_INVALID");
  }
  const invitation = await GroupInvitation.findOne({
    tokenHash: hashInvitationToken(rawToken),
  }).select("+tokenHash");
  if (!invitation) {
    throw new GroupServiceError(404, "Invitation link is invalid or expired", "INVITATION_INVALID");
  }
  const group = await Group.findOne({ _id: invitation.group, status: "active" });
  if (!group || group.settings?.invitationsEnabled === false) {
    throw new GroupServiceError(410, "This invitation is no longer available", "INVITATION_UNAVAILABLE");
  }
  if (
    !invitation.active ||
    (invitation.expiresAt && invitation.expiresAt <= now()) ||
    (invitation.maxUses !== null && invitation.uses >= invitation.maxUses)
  ) {
    throw new GroupServiceError(410, "This invitation is no longer available", "INVITATION_UNAVAILABLE");
  }
  return { invitation, group };
};

const createInvitation = async (groupId, userId, { expiresAt = null, maxUses = null } = {}) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "admin");
  if (group.settings?.invitationsEnabled === false) {
    throw new GroupServiceError(403, "Group invitations are disabled", "INVITATIONS_DISABLED");
  }

  const existing = await getActiveInvitation(group._id);
  if (existing) {
    const existingToken = decryptInvitationToken(existing);
    if (existingToken) {
      return {
        invitation: serializeInvitation(existing, true, existingToken),
        existing: true,
      };
    }
    await GroupInvitation.updateOne(
      { _id: existing._id, active: true },
      { $set: { active: false, revokedAt: now() } },
    );
  }

  let normalizedExpiry = null;
  if (expiresAt !== null && expiresAt !== undefined && expiresAt !== "") {
    normalizedExpiry = new Date(expiresAt);
    if (Number.isNaN(normalizedExpiry.getTime()) || normalizedExpiry <= now()) {
      throw new GroupServiceError(400, "Invitation expiration must be in the future", "INVALID_EXPIRATION");
    }
    if (normalizedExpiry.getTime() > Date.now() + MAX_INVITATION_LIFETIME_MS) {
      throw new GroupServiceError(400, "Invitation expiration cannot exceed one year", "INVALID_EXPIRATION");
    }
  }

  let normalizedMaxUses = null;
  if (maxUses !== null && maxUses !== undefined && maxUses !== "") {
    normalizedMaxUses = Number(maxUses);
    if (!Number.isInteger(normalizedMaxUses) || normalizedMaxUses < 1 || normalizedMaxUses > 1000000) {
      throw new GroupServiceError(400, "maxUses must be a positive integer", "INVALID_MAX_USES");
    }
  }

  const rawToken = crypto.randomBytes(32).toString("base64url");
  try {
    const invitation = await GroupInvitation.create({
      group: group._id,
      tokenHash: hashInvitationToken(rawToken),
      ...encryptInvitationToken(rawToken),
      createdBy: userId,
      expiresAt: normalizedExpiry,
      maxUses: normalizedMaxUses,
      uses: 0,
      active: true,
    });
    return { invitation: serializeInvitation(invitation, true, rawToken), existing: false };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const winner = await getActiveInvitation(group._id);
    if (!winner) throw error;
    return {
      invitation: serializeInvitation(winner, true, decryptInvitationToken(winner)),
      existing: true,
    };
  }
};

const listInvitations = async (groupId, userId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "admin");
  const invitations = await GroupInvitation.find({ group: group._id })
    .select(invitationFields)
    .sort({ createdAt: -1 })
    .lean();
  return invitations.map((invitation) =>
    serializeInvitation(invitation, invitation.active === true, decryptInvitationToken(invitation)),
  );
};

const revokeInvitation = async (groupId, userId, invitationId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "admin");
  if (!isValidObjectId(invitationId)) {
    throw new GroupServiceError(400, "Invalid invitation ID", "INVALID_INVITATION_ID");
  }
  const invitation = await GroupInvitation.findOneAndUpdate(
    { _id: invitationId, group: group._id, active: true },
    { $set: { active: false, revokedAt: now() } },
    { new: true },
  );
  if (!invitation) throw new GroupServiceError(404, "Invitation not found", "INVITATION_NOT_FOUND");
  return serializeInvitation(invitation);
};

const previewInvitation = async (rawToken) => {
  const { invitation, group } = await getInvitationForJoin(rawToken);
  return {
    invitation: serializeInvitation(invitation),
    group: {
      _id: group._id,
      name: group.name,
      description: group.description || "",
      picture: group.picture,
      memberCount: group.memberCount || 0,
      requiresApproval: group.settings?.approveNewMembers === true,
    },
  };
};

const consumeInvitation = async (groupId, invitationId) => {
  const invitation = await GroupInvitation.findOneAndUpdate(
    invitationAvailability(groupId, invitationId),
    { $inc: { uses: 1 } },
    { new: true },
  );
  if (!invitation) {
    throw new GroupServiceError(410, "This invitation is no longer available", "INVITATION_UNAVAILABLE");
  }
  return invitation;
};

const joinByInvitation = async (rawToken, userId) => {
  const { invitation, group } = await getInvitationForJoin(rawToken);
  const existing = await GroupMember.findOne({ group: group._id, user: userId });
  if (existing?.status === "active") {
    throw new GroupServiceError(409, "You are already a member of this group", "ALREADY_MEMBER");
  }
  if (existing?.status === "removed" || existing?.status === "banned") {
    throw new GroupServiceError(403, "You cannot join this group", "MEMBERSHIP_BLOCKED");
  }

  if (group.settings?.approveNewMembers === true) {
    const pending = await GroupJoinRequest.findOne({ group: group._id, user: userId, status: "pending" });
    if (pending) {
      return {
        pending: true,
        request: serializeJoinRequest(pending),
        group: {
          _id: group._id,
          name: group.name,
          description: group.description || "",
          picture: group.picture,
          memberCount: group.memberCount || 0,
          requiresApproval: true,
        },
      };
    }
    const request = await GroupJoinRequest.create({
      group: group._id,
      user: userId,
      invitation: invitation._id,
      status: "pending",
    });
    const requestingUser = await User.findById(userId)
      .select("_id name username")
      .lean();
    void notifyAdminsOfJoinRequest({
      groupId: group._id,
      group,
      request,
      user: requestingUser,
    });
    return {
      pending: true,
      request: serializeJoinRequest(request),
      group: {
        _id: group._id,
        name: group.name,
        description: group.description || "",
        picture: group.picture,
        memberCount: group.memberCount || 0,
        requiresApproval: true,
      },
    };
  }

  await consumeInvitation(group._id, invitation._id);
  const membership = existing || new GroupMember({ group: group._id, user: userId });
  membership.role = "member";
  membership.status = "active";
  membership.joinedAt = now();
  membership.leftAt = null;
  await membership.save();
  await syncMemberCount(group._id);
  return { joined: true, group: serializeGroup(group, membership) };
};

const listJoinRequests = async (groupId, userId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "admin");
  const requests = await GroupJoinRequest.find({ group: group._id, status: "pending" })
    .populate("user", "_id name username profilePic online lastSeen")
    .sort({ requestedAt: 1 })
    .lean();
  return requests.map(serializeJoinRequest);
};

const approveJoinRequest = async (groupId, userId, requestId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "admin");
  if (!isValidObjectId(requestId)) {
    throw new GroupServiceError(400, "Invalid join request ID", "INVALID_REQUEST_ID");
  }
  const request = await GroupJoinRequest.findOne({ _id: requestId, group: group._id, status: "pending" });
  if (!request) throw new GroupServiceError(404, "Pending join request not found", "REQUEST_NOT_FOUND");

  const targetUser = await User.findById(request.user).select("_id status").lean();
  if (!targetUser || targetUser.status === "banned") {
    request.status = "rejected";
    request.resolvedAt = now();
    request.resolvedBy = userId;
    await request.save();
    throw new GroupServiceError(403, "This account cannot join the group", "ACCOUNT_RESTRICTED");
  }

  const existing = await GroupMember.findOne({ group: group._id, user: request.user });
  if (existing?.status === "removed" || existing?.status === "banned") {
    throw new GroupServiceError(403, "This user cannot join the group", "MEMBERSHIP_BLOCKED");
  }
  if (existing?.status === "active") {
    request.status = "approved";
    request.resolvedAt = now();
    request.resolvedBy = userId;
    await request.save();
    return { approved: true, alreadyMember: true, request: serializeJoinRequest(request) };
  }

  await consumeInvitation(group._id, request.invitation);
  const targetMembership = existing || new GroupMember({ group: group._id, user: request.user });
  targetMembership.role = "member";
  targetMembership.status = "active";
  targetMembership.joinedAt = now();
  targetMembership.leftAt = null;
  await targetMembership.save();
  await syncMemberCount(group._id);

  request.status = "approved";
  request.resolvedAt = now();
  request.resolvedBy = userId;
  await request.save();
  return { approved: true, request: serializeJoinRequest(request), member: serializeMembership(targetMembership) };
};

const transferOwnership = async (groupId, userId, targetUserId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "owner");
  if (!isValidObjectId(targetUserId)) {
    throw new GroupServiceError(400, "Invalid member ID", "INVALID_MEMBER_ID");
  }
  if (asId(targetUserId) === asId(userId)) {
    throw new GroupServiceError(400, "Choose a different member to become the owner", "INVALID_ROLE_CHANGE");
  }
  const target = await GroupMember.findOne(activeMemberQuery(group._id, targetUserId));
  if (!target) throw new GroupServiceError(404, "Member not found", "MEMBER_NOT_FOUND");

  const session = await mongoose.startSession();
  try {
    let result = null;
    await session.withTransaction(async () => {
      const updated = await GroupMember.updateMany(
        { group: group._id, user: { $in: [userId, targetUserId] }, status: "active" },
        [
          {
            $set: {
              role: {
                $cond: [
                  { $eq: ["$user", mongoose.Types.ObjectId.createFromHexString(asId(targetUserId))] },
                  "owner",
                  "admin",
                ],
              },
            },
          },
        ],
        { session },
      );
      if (updated.modifiedCount !== 2) {
        throw new GroupServiceError(409, "Ownership transfer failed, try again", "TRANSFER_FAILED");
      }
      await Group.updateOne(
        { _id: group._id },
        { $set: { owner: mongoose.Types.ObjectId.createFromHexString(asId(targetUserId)) } },
        { session },
      );
      result = { groupId: group._id, previousOwnerId: asId(userId), newOwnerId: asId(targetUserId) };
    });
    return result;
  } finally {
    await session.endSession();
  }
};

const notifyGroupMembersOfClosure = async (group, actorId) => {
  const members = await GroupMember.find({ group: group._id, status: "active" })
    .select("user")
    .lean();
  return members
    .map((member) => asId(member.user))
    .filter((id) => id !== asId(actorId));
};

const deleteGroup = async (groupId, userId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  if (membership.role !== "owner") {
    throw new GroupServiceError(403, "Only the group owner can delete the group", "FORBIDDEN");
  }

  const memberIds = await notifyGroupMembersOfClosure(group, userId);

  await Group.updateOne(
    { _id: group._id },
    { $set: { status: "closed", closedAt: now() } },
  );
  await GroupInvitation.updateMany(
    { group: group._id, active: true },
    { $set: { active: false, revokedAt: now() } },
  );
  await GroupJoinRequest.updateMany(
    { group: group._id, status: "pending" },
    { $set: { status: "cancelled", resolvedAt: now(), resolvedBy: userId } },
  );
  await GroupMember.updateMany(
    { group: group._id, status: "active" },
    { $set: { status: "left", leftAt: now() } },
  );

  return { groupId: group._id, status: "closed", memberIds };
};

const updateMembership = async (groupId, userId, patch = {}) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  const updates = {};
  if (patch.notificationEnabled !== undefined) {
    if (typeof patch.notificationEnabled !== "boolean") {
      throw new GroupServiceError(400, "notificationEnabled must be a boolean", "INVALID_SETTINGS");
    }
    updates.notificationEnabled = patch.notificationEnabled;
  }
  if (patch.muted !== undefined) {
    updates.mutedUntil = patch.muted === true ? new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000) : null;
  }
  if (patch.mutedUntil !== undefined) {
    if (patch.mutedUntil === null) updates.mutedUntil = null;
    else {
      const date = new Date(patch.mutedUntil);
      if (Number.isNaN(date.getTime())) {
        throw new GroupServiceError(400, "Invalid mute duration", "INVALID_SETTINGS");
      }
      updates.mutedUntil = date;
    }
  }
  if (patch.archived !== undefined) {
    if (typeof patch.archived !== "boolean") {
      throw new GroupServiceError(400, "archived must be a boolean", "INVALID_SETTINGS");
    }
    updates.archived = patch.archived;
  }
  if (!Object.keys(updates).length) {
    throw new GroupServiceError(400, "Nothing to update", "INVALID_SETTINGS");
  }
  Object.assign(membership, updates);
  await membership.save();
  return serializeGroup(group, membership);
};

const rejectJoinRequest = async (groupId, userId, requestId) => {
  const { group, membership } = await requireGroupContext(groupId, userId);
  requireRole(membership, "admin");
  if (!isValidObjectId(requestId)) {
    throw new GroupServiceError(400, "Invalid join request ID", "INVALID_REQUEST_ID");
  }
  const request = await GroupJoinRequest.findOneAndUpdate(
    { _id: requestId, group: group._id, status: "pending" },
    { $set: { status: "rejected", resolvedAt: now(), resolvedBy: userId } },
    { new: true },
  );
  if (!request) throw new GroupServiceError(404, "Pending join request not found", "REQUEST_NOT_FOUND");
  return { rejected: true, request: serializeJoinRequest(request) };
};

module.exports = {
  GroupServiceError,
  ROLE_RANK,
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
  hashInvitationToken,
  requireGroupContext,
  requireRole,
  syncMemberCount,
  isValidObjectId,
};
