// Live end-to-end group test against the running server.
// Creates throwaway users, runs the full group lifecycle, then deletes them.
const mongoose = require("mongoose");
require("dotenv").config();
const jwt = require("jsonwebtoken");
const io = require("socket.io-client");

const BASE = "http://localhost:3110";
const results = [];
const log = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`);
};

const User = require("../model/user");
const Group = require("../model/group");
const GroupMember = require("../model/groupMember");
const GroupMessage = require("../model/groupMessage");
const GroupInvitation = require("../model/groupInvitation");

const tokenFor = (user) =>
  jwt.sign(
    { id: String(user._id), tokenVersion: user.tokenVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: "2h" },
  );

const api = async (token, method, path, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  const stamp = Date.now() % 100000;
  const mk = async (phone, name) =>
    User.findOneAndUpdate(
      { PhoneNumber: phone },
      {
        $setOnInsert: {
          PhoneNumber: phone,
          name,
          status: "active",
          tokenVersion: 0,
        },
      },
      { upsert: true, new: true },
    );
  const alice = await mk(`+23399${stamp % 100000}`, "Alice Test");
  const bob = await mk(`+23398${stamp % 100000}`, "Bob Test");
  const carol = await mk(`+23397${stamp % 100000}`, "Carol Test");
  const [aliceT, bobT, carolT] = [
    tokenFor(alice),
    tokenFor(bob),
    tokenFor(carol),
  ];

  // 1. create group
  let r = await api(aliceT, "POST", "/api/groups/create", {
    name: `Test Group ${stamp}`,
  });
  log(
    "create group (/groups/create alias)",
    r.status === 201 && r.data.group?._id,
    `status=${r.status}`,
  );
  const groupId = r.data.group?._id;
  if (!groupId) throw new Error("no group");

  // 2. creator is owner
  r = await api(aliceT, "GET", `/api/groups/${groupId}`);
  log(
    "creator is owner+member",
    r.data.group?.owner === String(alice._id) &&
      r.data.group?.membership?.role === "owner" &&
      r.data.group?.memberCount === 1,
  );

  // 3. member management: alice adds bob
  r = await api(aliceT, "POST", `/api/groups/${groupId}/members`, {
    memberIds: [String(bob._id)],
  });
  log(
    "owner adds member",
    r.status === 201 && r.data.addedCount === 1 && r.data.memberCount === 2,
  );

  // 4. bob sends message via socket
  const bobSocket = io(BASE, {
    transports: ["websocket"],
    auth: { token: bobT },
  });
  await new Promise((res, rej) => {
    bobSocket.once("connect", res);
    bobSocket.once("connect_error", rej);
  });
  const joined = await bobSocket.emitWithReject("group:join", { groupId });
  const sendResult = await new Promise((resolve) => {
    bobSocket.emit(
      "group:message:send",
      { groupId, clientId: `t-${stamp}-1`, text: "hello from bob" },
      resolve,
    );
  });
  log(
    "member sends message via socket",
    sendResult?.ok === true && sendResult.message?.text === "hello from bob",
  );
  const messageId = sendResult.message?._id;

  // 5. dedup: same clientId again
  const dup = await new Promise((resolve) => {
    bobSocket.emit(
      "group:message:send",
      { groupId, clientId: `t-${stamp}-1`, text: "hello from bob" },
      resolve,
    );
  });
  log(
    "duplicate clientId does not duplicate message",
    dup?.ok === true &&
      dup.duplicate === true &&
      dup.message?._id === messageId,
  );

  // 6. alice receives message in room
  const aliceSocket = io(BASE, {
    transports: ["websocket"],
    auth: { token: aliceT },
  });
  await new Promise((res) => aliceSocket.once("connect", res));
  await aliceSocket.emitWithReject("group:join", { groupId });
  const received = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 4000);
    aliceSocket.on("group:message:new", (m) => {
      if (m._id === messageId) {
        clearTimeout(timer);
        resolve(m);
      }
    });
    // re-send trigger via carol not needed; alice already got history? send another from bob
    bobSocket.emit(
      "group:message:send",
      { groupId, clientId: `t-${stamp}-2`, text: "second message" },
      () => {},
    );
  });
  log("real-time delivery to group room", !!received);

  // 7. history + membership check
  r = await api(aliceT, "GET", `/api/groups/${groupId}`);
  log("group details show 2 members", r.data.group?.memberCount === 2);

  // 8. promote bob
  r = await api(aliceT, "POST", `/api/groups/${groupId}/admins`, {
    userId: String(bob._id),
  });
  log("owner promotes member to admin", r.status === 200);
  r = await api(aliceT, "GET", `/api/groups/${groupId}`);
  const bobRow = r.data.group.members.find(
    (m) => String(m.userId) === String(bob._id),
  );
  log("promoted role persisted", bobRow?.role === "admin");

  // 9. non-admin cannot change settings — use carol? carol not a member. Add carol first.
  r = await api(bobT, "POST", `/api/groups/${groupId}/members`, {
    memberIds: [String(carol._id)],
  });
  log("admin adds member (bob is admin now)", r.status === 201);

  // carol (plain member) tries to change settings
  r = await api(carolT, "PATCH", `/api/groups/${groupId}/settings`, {
    settings: { sendMessages: "admins" },
  });
  log(
    "unauthorized member cannot change settings",
    r.status === 403,
    `status=${r.status}`,
  );

  // carol tries to promote herself
  r = await api(carolT, "POST", `/api/groups/${groupId}/admins`, {
    userId: String(carol._id),
  });
  log("member cannot promote self", r.status === 403, `status=${r.status}`);

  // 10. admin-only messaging
  r = await api(bobT, "PATCH", `/api/groups/${groupId}/settings`, {
    settings: { sendMessages: "admins" },
  });
  log("admin sets sendMessages=admins", r.status === 200);
  const carolSend = await new Promise((resolve) => {
    // carol socket
    const carolSocket = io(BASE, {
      transports: ["websocket"],
      auth: { token: carolT },
    });
    carolSocket.on("connect", () => {
      carolSocket.emit("group:join", { groupId }, () => {
        carolSocket.emit(
          "group:message:send",
          { groupId, clientId: `t-${stamp}-c1`, text: "carol tries" },
          (resp) => {
            carolSocket.disconnect();
            resolve(resp);
          },
        );
      });
    });
  });
  log(
    "member blocked from sending when admins-only",
    carolSend?.ok === false && carolSend.code === "SEND_FORBIDDEN",
    carolSend?.code || "",
  );

  // 11. invitations
  r = await api(aliceT, "PATCH", `/api/groups/${groupId}/settings`, {
    settings: { sendMessages: "everyone" },
  });
  r = await api(aliceT, "POST", `/api/groups/${groupId}/invitations`, {
    maxUses: 1,
  });
  const inv = r.data.invitation;
  log(
    "admin creates invitation link",
    r.status === 201 && !!inv?.token,
    `url=${(inv?.inviteUrl || "").slice(0, 50)}...`,
  );
  const token = inv.token;

  // 12. preview + join by link (new user via link is carol? she's a member already — use a 4th user)
  const dave = await mk(`+23396${stamp % 100000}`, "Dave Test");
  const daveT = tokenFor(dave);
  r = await api(daveT, "GET", `/api/groups/invitations/${token}`);
  log(
    "invitation preview works",
    r.status === 200 && r.data.group?.name === `Test Group ${stamp}`,
  );
  r = await api(daveT, "POST", `/api/groups/join/${token}`);
  log("join via invitation works", r.status === 200 && r.data.joined === true);

  // 13. maxUses=1 exhausted
  const eve = await mk(`+23395${stamp % 100000}`, "Eve Test");
  r = await api(tokenFor(eve), "POST", `/api/groups/join/${token}`);
  log("exhausted invitation rejected", r.status === 410, `status=${r.status}`);

  // 14. revoked link
  r = await api(aliceT, "POST", `/api/groups/${groupId}/invitations`, {});
  const inv2 = r.data.invitation;
  await api(aliceT, "DELETE", `/api/groups/${groupId}/invitations/${inv2._id}`);
  r = await api(tokenFor(eve), "GET", `/api/groups/invitations/${inv2.token}`);
  log("revoked invitation rejected", r.status === 410, `status=${r.status}`);

  // 15. approve-new-members flow
  r = await api(aliceT, "PATCH", `/api/groups/${groupId}/settings`, {
    settings: { approveNewMembers: true },
  });
  r = await api(aliceT, "POST", `/api/groups/${groupId}/invitations`, {});
  const inv3 = r.data.invitation;
  r = await api(tokenFor(eve), "POST", `/api/groups/join/${inv3.token}`);
  log(
    "join request created when approval required",
    r.status === 202 && r.data.pending === true,
  );
  const reqId = r.data.request?._id;
  r = await api(aliceT, "GET", `/api/groups/${groupId}/requests`);
  log(
    "admin sees pending request",
    r.data.requests?.some((rq) => rq._id === reqId),
  );
  r = await api(
    tokenFor(dave),
    "POST",
    `/api/groups/${groupId}/requests/${reqId}/approve`,
  );
  log(
    "non-admin cannot approve request",
    r.status === 403,
    `status=${r.status}`,
  );
  r = await api(
    aliceT,
    "POST",
    `/api/groups/${groupId}/requests/${reqId}/approve`,
  );
  log("admin approves request", r.status === 200 && r.data.approved === true);

  // 16. removed user loses socket access + cannot rejoin
  r = await api(
    aliceT,
    "DELETE",
    `/api/groups/${groupId}/members/${String(dave._id)}`,
  );
  log("admin removes member", r.status === 200);
  const daveJoin2 = await api(daveT, "POST", `/api/groups/join/${inv3.token}`);
  log(
    "removed user blocked from old invitation",
    daveJoin2.status === 403,
    `status=${daveJoin2.status}`,
  );
  const daveMsg = await api(daveT, "GET", `/api/groups/${groupId}`);
  log(
    "removed user cannot read group",
    daveJoin2.status === 403 && daveMsg.status === 403,
  );

  // 17. leave (bob is admin, another admin remains)
  r = await api(carolT, "POST", `/api/groups/${groupId}/leave`);
  log("member leaves group", r.status === 200);
  r = await api(carolT, "GET", `/api/groups/${groupId}`);
  log("left member loses access", r.status === 403);

  // 18. owner cannot leave without transfer
  r = await api(aliceT, "POST", `/api/groups/${groupId}/leave`);
  log(
    "owner blocked from leaving before transfer",
    r.status === 409,
    `status=${r.status}`,
  );

  // 19. transfer ownership
  r = await api(aliceT, "POST", `/api/groups/${groupId}/owner`, {
    userId: String(bob._id),
  });
  log(
    "ownership transfer works",
    r.status === 200 && r.data.newOwnerId === String(bob._id),
  );
  r = await api(bobT, "GET", `/api/groups/${groupId}`);
  log("new owner reflected", r.data.group?.owner === String(bob._id));
  const aliceRow = r.data.group.members.find(
    (m) => String(m.userId) === String(alice._id),
  );
  log("old owner became admin", aliceRow?.role === "admin");

  // 20. old owner (now admin) can leave
  r = await api(aliceT, "POST", `/api/groups/${groupId}/leave`);
  log("former owner can leave after transfer", r.status === 200);

  // 21. non-owner cannot delete
  const eveT = tokenFor(eve);
  r = await api(eveT, "DELETE", `/api/groups/${groupId}`);
  log("non-owner cannot delete group", r.status === 403, `status=${r.status}`);

  // 22. owner deletes group
  r = await api(bobT, "DELETE", `/api/groups/${groupId}`);
  log("owner deletes group", r.status === 200 && r.data.status === "closed");
  r = await api(bobT, "GET", `/api/groups/${groupId}`);
  log("closed group no longer accessible", r.status === 404);
  r = await api(bobT, "POST", `/api/groups/${groupId}/invitations`, {});
  log(
    "closed group rejects new invitations",
    r.status === 404 || r.status === 403,
  );
  const invCount = await GroupInvitation.countDocuments({
    group: groupId,
    active: true,
  });
  log("all invitations revoked on delete", invCount === 0);
  const activeMembers = await GroupMember.countDocuments({
    group: groupId,
    status: "active",
  });
  log("memberships cleared on delete", activeMembers === 0);
  const msgCount = await GroupMessage.countDocuments({ group: groupId });
  log(
    "messages retained (not destroyed) after delete",
    msgCount >= 3,
    `count=${msgCount}`,
  );

  // 23. unread counts in list
  const g2 = await api(bobT, "POST", "/api/groups", {
    name: `Unread ${stamp}`,
    memberIds: [String(carol._id)],
  });
  const g2id = g2.data.group?._id;
  const carolSock = io(BASE, {
    transports: ["websocket"],
    auth: { token: carolT },
  });
  await new Promise((res) => carolSock.once("connect", res));
  await carolSock.emitWithReject("group:join", { groupId: g2id });
  await new Promise((resolve) =>
    carolSock.emit(
      "group:message:send",
      { groupId: g2id, clientId: `u-${stamp}`, text: "unread test" },
      resolve,
    ),
  );
  const list = await api(carolT, "GET", "/api/groups");
  const g2row = (list.data.groups || []).find((g) => g._id === g2id);
  log(
    "unread count exposed in group list",
    typeof g2row?.unreadCount === "number",
    `unread=${g2row?.unreadCount}`,
  );

  // cleanup sockets
  [bobSocket, aliceSocket, carolSock].forEach((s) => s.disconnect());

  // cleanup test data
  const ids = [alice._id, bob._id, carol._id, dave._id, eve._id];
  await Promise.all([
    Group.deleteMany({ _id: { $in: [groupId, g2id] } }),
    GroupMember.deleteMany({ group: { $in: [groupId, g2id] } }),
    GroupMessage.deleteMany({ group: { $in: [groupId, g2id] } }),
    GroupInvitation.deleteMany({ group: { $in: [groupId, g2id] } }),
    User.deleteMany({ _id: { $in: ids } }),
  ]);

  const passed = results.filter((r2) => r2.ok).length;
  console.log(`\n=== ${passed}/${results.length} passed ===`);
  if (passed !== results.length) process.exitCode = 1;
  await mongoose.disconnect();
  process.exit(process.exitCode || 0);
}

// socket helper: promise-based emit with ack
io.Socket.prototype.emitWithReject = function (event, payload) {
  return new Promise((resolve, reject) => {
    this.emit(event, payload, (res) =>
      res?.ok === false
        ? reject(Object.assign(new Error(res.message), res))
        : resolve(res),
    );
  });
};

main().catch(async (err) => {
  console.error("FATAL:", err.message);
  const passed = results.filter((r) => r.ok).length;
  console.log(`=== ${passed}/${results.length} passed before failure ===`);
  process.exitCode = 1;
  try {
    await mongoose.disconnect();
  } catch {}
  process.exit(1);
});
