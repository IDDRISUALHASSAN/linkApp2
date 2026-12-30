const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const GroupMessage = require("../model/groupMessage");
const {
  attachGroupSocketHandlers,
  groupRoom,
  userRoom,
} = require("../services/groupSocketService");

const objectId = () => new mongoose.Types.ObjectId().toString();

test("group socket room names are scoped by group and user identity", () => {
  const groupId = objectId();
  const userId = objectId();
  assert.equal(groupRoom(groupId), `group:${groupId}`);
  assert.equal(userRoom(userId), `member:${userId}`);
});

test("group socket handlers reject invalid group IDs before room access", async () => {
  let connectionHandler;
  const io = {
    on(event, handler) {
      if (event === "connection") connectionHandler = handler;
    },
  };
  const emitted = [];
  const joined = [];
  const handlers = new Map();
  const socket = {
    id: "socket-test",
    data: { userId: objectId() },
    join(room) { joined.push(room); },
    leave() {},
    on(event, handler) { handlers.set(event, handler); },
    emit(event, payload) { emitted.push({ event, payload }); },
  };

  attachGroupSocketHandlers(io);
  connectionHandler(socket);
  assert.equal(joined[0], userRoom(socket.data.userId));

  let joinAck;
  await handlers.get("group:join")({ groupId: "not-an-object-id" }, (payload) => {
    joinAck = payload;
  });
  assert.equal(joinAck.ok, false);
  assert.equal(joinAck.code, "INVALID_GROUP_ID");
  assert.equal(emitted.at(-1).event, "group:error");

  let sendAck;
  await handlers.get("group:message:send")(
    { groupId: "not-an-object-id", clientId: "client-1", text: "hello" },
    (payload) => { sendAck = payload; },
  );
  assert.equal(sendAck.ok, false);
  assert.equal(sendAck.code, "INVALID_GROUP_ID");
});

test("group system messages expose the supported event vocabulary", () => {
  const eventTypes = GroupMessage.schema.path("systemEvent.type").enumValues;
  assert.ok(eventTypes.includes("group_permissions_changed"));
  assert.ok(eventTypes.includes("group_name_changed"));
  assert.ok(eventTypes.includes("member_removed"));
});
