const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getFcmTokens,
  normalizeTokens,
  sendFcmNotification,
} = require("../notificationHelper");

const firebaseEnvironmentKeys = [
  "FIREBASE_PROJECT_ID",
  "FIREBASE_CLIENT_EMAIL",
  "FIREBASE_PRIVATE_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
];

test("normalizes and deduplicates FCM tokens", () => {
  assert.deepEqual(
    normalizeTokens([" token-a ", "token-a", "", null, "token-b"]),
    ["token-a", "token-b"],
  );
});

test("collects singular and multi-device FCM tokens", () => {
  assert.deepEqual(
    getFcmTokens({ fcmToken: "token-a", fcmTokens: ["token-a", "token-b"] }),
    ["token-a", "token-b"],
  );
});

test("returns a controlled result when Firebase is not configured", async () => {
  const previousEnvironment = new Map(
    firebaseEnvironmentKeys.map((key) => [key, process.env[key]]),
  );
  firebaseEnvironmentKeys.forEach((key) => {
    delete process.env[key];
  });

  try {
    const result = await sendFcmNotification("token-a", "Title", "Body");
    assert.equal(result.success, false);
    assert.equal(result.delivery, "not_configured");
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
