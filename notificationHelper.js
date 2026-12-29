// DEPRECATED: direct FCM sending has been removed.
//
// All push notifications now go through services/push.js, which uses
// expo-server-sdk and the user's expoPushToken / expoPushTokens fields.
//
// This file remains only as a compatibility shim for the token-registration
// and token-removal endpoints (/push-token, /save-token, DELETE /push-token)
// and for legacy FCM token storage cleanup. It sends NOTHING.

const User = require("./model/user");

const normalizeTokens = (tokens) => [
  ...new Set(
    (Array.isArray(tokens) ? tokens : [tokens])
      .filter((token) => typeof token === "string")
      .map((token) => token.trim())
      .filter(Boolean),
  ),
];

// Legacy FCM token storage helpers (kept for client migration / cleanup only).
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

// Legacy: returns FCM tokens if any are still stored. New code should use
// services/push.js collectExpoPushTokens(user) instead.
const getFcmTokens = (user) =>
  normalizeTokens([...(user?.fcmTokens || []), user?.fcmToken]);

// Removed: sendFcmNotification (direct Firebase send). Any call now logs a
// deprecation warning and does nothing, so no leftover code silently sends
// through Firebase.
const sendFcmNotification = async () => {
  console.warn(
    "[Push] sendFcmNotification() was removed — use services/push.js sendPushNotification() instead.",
  );
  return {
    success: false,
    delivery: "removed",
    reason: "fcm_direct_send_removed",
  };
};

module.exports = {
  clearFcmToken,
  getFcmTokens,
  normalizeTokens,
  sendFcmNotification,
};
