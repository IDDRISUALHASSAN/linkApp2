const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Group = require("../model/group");
const GroupMember = require("../model/groupMember");
const GroupMessage = require("../model/groupMessage");
const GroupInvitation = require("../model/groupInvitation");
const GroupJoinRequest = require("../model/groupJoinRequest");
const { AUDIO_MIME, DOCUMENT_MIME, IMAGE_MIME, VIDEO_MIME } = require("../controllers/groupMediaController");
const {
  GroupServiceError,
  ROLE_RANK,
  createGroup,
  hashInvitationToken,
  requireRole,
} = require("../services/groupService");

const objectId = () => new mongoose.Types.ObjectId().toString();

test("group schemas define the role/status invariants and unique membership indexes", () => {
  assert.deepEqual(GroupMember.schema.path("role").enumValues, ["owner", "admin", "member"]);
  assert.deepEqual(GroupMember.schema.path("status").enumValues, ["active", "left", "removed", "banned"]);
  assert.equal(GroupMember.schema.path("group").options.required, true);
  assert.equal(GroupMember.schema.path("user").options.required, true);

  const memberIndexes = GroupMember.schema.indexes();
  assert.ok(memberIndexes.some(([fields, options]) =>
    fields.group === 1 && fields.user === 1 && options.unique === true,
  ));

  const messageIndexes = GroupMessage.schema.indexes();
  assert.ok(messageIndexes.some(([fields, options]) =>
    fields.group === 1 && fields.sender === 1 && fields.clientId === 1 && options.unique === true,
  ));
});

test("group schema defaults start an active group with safe permissions", () => {
  const group = new Group({ name: "Project team", owner: objectId(), createdBy: objectId() });
  assert.equal(group.status, "active");
  assert.equal(group.memberCount, 1);
  assert.equal(group.settings.editInfo, "admins");
  assert.equal(group.settings.sendMessages, "everyone");
  assert.equal(group.settings.addMembers, "everyone");
  assert.equal(group.settings.approveNewMembers, false);
  assert.equal(group.settings.invitationsEnabled, true);
});

test("group role hierarchy permits owner and admin only at their levels", () => {
  assert.equal(ROLE_RANK.member, 1);
  assert.equal(ROLE_RANK.admin, 2);
  assert.equal(ROLE_RANK.owner, 3);
  assert.throws(
    () => requireRole({ role: "member" }, "admin"),
    (error) => error instanceof GroupServiceError && error.statusCode === 403,
  );
  assert.doesNotThrow(() => requireRole({ role: "owner" }, "admin"));
});

test("group creation rejects invalid input before touching persistence", async () => {
  await assert.rejects(
    () => createGroup({ userId: objectId(), name: "" }),
    (error) => error instanceof GroupServiceError && error.code === "NAME_REQUIRED",
  );

  await assert.rejects(
    () => createGroup({ userId: objectId(), name: "Team", memberIds: ["not-an-object-id"] }),
    (error) => error instanceof GroupServiceError && error.code === "INVALID_ID",
  );
});

test("group message schema requires group, sender, and idempotency client ID", () => {
  const message = new GroupMessage({ text: "hello", type: "text" });
  const error = message.validateSync();
  assert.ok(error);
  assert.ok(error.errors.group);
  assert.ok(error.errors.sender);
  assert.ok(error.errors.clientId);
});

test("group media allowlists cover private-chat-compatible media families", () => {
  assert.ok(IMAGE_MIME.includes("image/jpeg"));
  assert.ok(VIDEO_MIME.includes("video/mp4"));
  assert.ok(AUDIO_MIME.includes("audio/mpeg"));
  assert.ok(DOCUMENT_MIME.includes("application/pdf"));
  assert.ok(GroupMessage.schema.path("type").enumValues.includes("audio"));
});

test("invitation tokens are stored as one-way SHA-256 hashes", () => {
  const rawToken = "invite-token-for-test";
  const hash = hashInvitationToken(rawToken);
  assert.equal(hash.length, 64);
  assert.notEqual(hash, rawToken);
  assert.equal(hash, hashInvitationToken(rawToken));
  assert.notEqual(hash, hashInvitationToken(`${rawToken}-different`));
  assert.equal(GroupInvitation.schema.path("tokenHash").options.select, false);
});

test("invitation and join request schemas enforce lifecycle values", () => {
  assert.deepEqual(GroupJoinRequest.schema.path("status").enumValues, [
    "pending",
    "approved",
    "rejected",
    "cancelled",
  ]);
  assert.equal(GroupInvitation.schema.path("maxUses").options.min, 1);
  assert.equal(GroupInvitation.schema.path("uses").options.min, 0);

  assert.equal(GroupInvitation.schema.path("tokenCiphertext").options.select, false);
  assert.equal(GroupInvitation.schema.path("tokenIv").options.select, false);
  assert.equal(GroupInvitation.schema.path("tokenTag").options.select, false);
  const invitationIndexes = GroupInvitation.schema.indexes();
  assert.ok(invitationIndexes.some(([fields, options]) => fields.tokenHash === 1 && options.unique === true));
  assert.ok(invitationIndexes.some(([fields, options]) =>
    fields.group === 1 && fields.active === 1 && options.unique === true &&
    options.partialFilterExpression.active === true,
  ));

  const requestIndexes = GroupJoinRequest.schema.indexes();
  assert.ok(requestIndexes.some(([fields, options]) =>
    fields.group === 1 && fields.user === 1 && fields.status === 1 &&
    options.unique === true && options.partialFilterExpression.status === "pending",
  ));
});


test("group service exposes ownership transfer and deletion", async () => {
  const {
    transferOwnership,
    deleteGroup,
    updateMembership,
  } = require("../services/groupService");
  assert.equal(typeof transferOwnership, "function");
  assert.equal(typeof deleteGroup, "function");
  assert.equal(typeof updateMembership, "function");

  await assert.rejects(
    () => transferOwnership("not-an-id", objectId(), objectId()),
    (error) => error instanceof GroupServiceError && error.code === "INVALID_GROUP_ID",
  );
  await assert.rejects(
    () => deleteGroup("not-an-id", objectId()),
    (error) => error instanceof GroupServiceError && error.code === "INVALID_GROUP_ID",
  );
});

test("membership update schema stores per-user archive and mute preferences", () => {
  assert.equal(GroupMember.schema.path("archived").options.default, false);
  assert.ok(GroupMember.schema.path("mutedUntil"));
  assert.ok(GroupMember.schema.path("notificationEnabled"));
});
