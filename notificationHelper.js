const User = require("./model/user");
const { getFirebaseMessaging } = require("./config/firebaseAdmin");

const FCM_BATCH_SIZE = 500;
const INVALID_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);

const normalizeTokens = (tokens) => [
  ...new Set(
    (Array.isArray(tokens) ? tokens : [tokens])
      .filter((token) => typeof token === "string")
      .map((token) => token.trim())
      .filter(Boolean),
  ),
];

const getFcmTokens = (user) =>
  normalizeTokens([...(user?.fcmTokens || []), user?.fcmToken]);

const clearFcmToken = async (token, userId) => {
  if (!token) return;
  const scope = userId ? { _id: userId } : {};
  await User.updateOne(
    { ...scope, fcmTokens: token },
    { $pull: { fcmTokens: token } },
  );
  await User.updateOne(
    { ...scope, fcmToken: token },
    { $set: { fcmToken: "" } },
  );
};

const toFcmData = (data) => {
  if (!data || typeof data !== "object") return {};
  return Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === "string" ? value : String(value)]),
  );
};

const isInvalidTokenError = (code) => INVALID_TOKEN_CODES.has(code);

/**
 * Sends an FCM notification to one or more registration tokens.
 * Provider failures are returned as a result so notification producers do not
 * fail an already-completed user action.
 */
const sendFcmNotification = async (tokens, title, body, data = {}, options = {}) => {
  const tokenList = normalizeTokens(tokens);
  if (tokenList.length === 0) {
    return { success: false, delivery: "not_sent", reason: "missing_token" };
  }

  let messaging;
  try {
    messaging = getFirebaseMessaging();
  } catch (error) {
    console.error("[Push] Firebase is not configured:", error.message || error);
    return {
      success: false,
      delivery: "not_configured",
      reason: "firebase_not_configured",
    };
  }

  const result = {
    success: false,
    delivery: "not_accepted",
    attempted: tokenList.length,
    accepted: 0,
    failed: 0,
    invalidTokens: 0,
    requestErrors: 0,
  };
  const fcmData = toFcmData(data);

  for (let start = 0; start < tokenList.length; start += FCM_BATCH_SIZE) {
    const batch = tokenList.slice(start, start + FCM_BATCH_SIZE);
    const message = {
      tokens: batch,
      notification: {
        title: String(title || "New notification"),
        body: String(body || "You have a new notification"),
      },
      data: fcmData,
      android: {
        notification: {
          channelId: options.channelId || "default",
          sound: "default",
        },
      },
      apns: {
        payload: {
          aps: { sound: "default" },
        },
      },
    };

    try {
      const response = await messaging.sendEachForMulticast(message);
      result.accepted += response.successCount;
      result.failed += response.failureCount;

      await Promise.all(
        response.responses.map(async (sendResponse, index) => {
          if (sendResponse.success) return;
          const code = sendResponse.error?.code || "messaging/send-failed";
          if (!isInvalidTokenError(code)) return;
          result.invalidTokens += 1;
          try {
            await clearFcmToken(batch[index], options.userId);
          } catch (cleanupError) {
            console.error("[Push] Failed to clear invalid FCM token:", cleanupError.message || cleanupError);
          }
        }),
      );
    } catch (error) {
      result.failed += batch.length;
      result.requestErrors += 1;
      console.error("[Push] FCM request failed:", error.message || error);
    }
  }

  result.success = result.accepted > 0;
  result.delivery = result.success ? "accepted_by_fcm" : "not_accepted";
  console.log(
    `[Push] FCM result: attempted=${result.attempted}, accepted=${result.accepted}, failed=${result.failed}, invalid=${result.invalidTokens}`,
  );
  return result;
};

module.exports = {
  FCM_BATCH_SIZE,
  clearFcmToken,
  getFcmTokens,
  normalizeTokens,
  sendFcmNotification,
};
