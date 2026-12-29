const test = require("node:test");
const assert = require("node:assert/strict");
const { collectExpoPushTokens, maskToken } = require("../services/push");

const EXPO_TOKEN = "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]";

test("collects singular and multi-device expo tokens, deduplicated", () => {
  assert.deepEqual(
    collectExpoPushTokens({
      expoPushToken: EXPO_TOKEN,
      expoPushTokens: [EXPO_TOKEN, "  ", EXPO_TOKEN],
    }),
    [EXPO_TOKEN],
  );
});

test("filters out malformed tokens", () => {
  assert.deepEqual(
    collectExpoPushTokens({
      expoPushTokens: ["not-a-token", EXPO_TOKEN, "fcm-legacy-token"],
    }),
    [EXPO_TOKEN],
  );
});

test("masks tokens for logging", () => {
  const masked = maskToken(EXPO_TOKEN);
  assert.ok(!masked.includes("aaaaaaaaaaaaaaaa"));
  assert.ok(masked.startsWith("ExponentPu"));
});
