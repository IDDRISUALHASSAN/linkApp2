const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildNotificationBody,
  isNotificationAllowed,
} = require("../services/notificationService");

test("notification preferences default to enabled", () => {
  assert.equal(isNotificationAllowed({ notificationPrefs: {} }, "follow"), true);
});

test("global preference suppresses every social notification", () => {
  assert.equal(
    isNotificationAllowed({ notificationPrefs: { all: false } }, "comment"),
    false,
  );
});

test("category preferences suppress only their category", () => {
  const recipient = { notificationPrefs: { comments: false } };
  assert.equal(isNotificationAllowed(recipient, "comment"), false);
  assert.equal(isNotificationAllowed(recipient, "follow"), true);
});

test("builds a bounded comment preview", () => {
  const text = "a".repeat(70);
  assert.equal(buildNotificationBody("comment", text), `commented: ${"a".repeat(60)}...`);
});
