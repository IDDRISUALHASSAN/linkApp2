// Unified push notification service.
//
// ALL notification sending (likes, comments, replies, follows, comment likes,
// messages, file messages, inquiries, moderation, test pushes) goes through
// here. It talks ONLY to the Expo Push API using the user's expoPushTokens /
// expoPushToken fields. Direct FCM sending is deprecated and removed.
//
// Guarantees:
//  - Never throws into an API response: all errors are returned as a result.
//  - Validates tokens with Expo.isExpoPushToken before sending.
//  - Sends in chunks of 100 (Expo's limit).
//  - Uses android channelId "default".
//  - Collects receipts a few minutes later; removes DeviceNotRegistered
//    tokens from the user document; logs receipt errors without full tokens.

const User = require("../model/user");
const { Expo } = require("expo-server-sdk");

const expo = new Expo();
const CHUNK_SIZE = 100; // Expo push API limit
const RECEIPT_DELAY_MS =
  Number(process.env.EXPO_RECEIPT_DELAY_MS) || 3 * 60 * 1000;
const RECEIPT_CHUNK_SIZE = 300; // Expo receipt API limit is 1000; stay safe

const maskToken = (token) => {
  if (typeof token !== "string" || token.length < 12) return "[token]";
  return `${token.slice(0, 10)}...${token.slice(-4)}`;
};

const collectExpoPushTokens = (user) => {
  const raw = [...(user?.expoPushTokens || []), user?.expoPushToken]
    .filter((t) => typeof t === "string")
    .map((t) => t.trim())
    .filter(Boolean);
  const valid = [];
  for (const token of new Set(raw)) {
    if (Expo.isExpoPushToken(token)) {
      valid.push(token);
    } else {
      console.warn(`[Push] Skipping malformed push token ${maskToken(token)}`);
    }
  }
  return valid;
};

const removePushToken = async (token, userId) => {
  try {
    const scope = userId ? { _id: userId } : { expoPushTokens: token };
    await User.updateOne(scope, { $pull: { expoPushTokens: token } });
    await User.updateOne(
      { ...scope, expoPushToken: token },
      { $set: { expoPushToken: "" } },
    );
  } catch (error) {
    console.error(
      "[Push] Failed to remove dead token:",
      error.message || error,
    );
  }
};

const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

/**
 * Send a push notification to one or more Expo push tokens.
 *
 * @param {string[]|string} tokens - Expo push token(s)
 * @param {string} title
 * @param {string} body
 * @param {object} data - stringifiable payload
 * @param {object} [options] - { userId } used to clean up dead tokens
 * @returns {Promise<object>} result summary; NEVER throws
 */
const sendPushNotification = async (
  tokens,
  title,
  body,
  data = {},
  options = {},
) => {
  const tokenList = collectExpoPushTokens({ expoPushTokens: tokens });
  const result = {
    success: false,
    delivery: "not_sent",
    attempted: tokenList.length,
    accepted: 0,
    failed: 0,
    invalidTokens: 0,
    requestErrors: 0,
    ticketIds: [],
    reason: null,
  };
  if (tokenList.length === 0) {
    result.reason = "missing_token";
    return result;
  }
  const payloadData = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v !== undefined && v !== null)
      payloadData[k] = typeof v === "string" ? v : String(v);
  }
  const messages = tokenList.map((to) => ({
    to,
    title: String(title || "New notification"),
    body: String(body || "You have a new notification"),
    data: payloadData,
    sound: "default",
    channelId: "default",
  }));

  const toUser = options.userId;
  const tickets = [];
  for (const batch of chunk(messages, CHUNK_SIZE)) {
    try {
      const ticketChunks = await expo.sendPushNotificationsAsync(batch);
      tickets.push(...ticketChunks);
    } catch (error) {
      result.requestErrors += 1;
      result.failed += batch.length;
      console.error("[Push] Expo request failed:", error.message || error);
    }
  }

  for (const [i, ticket] of tickets.entries()) {
    if (ticket.status === "ok") {
      result.accepted += 1;
      if (ticket.id) result.ticketIds.push(ticket.id);
    } else {
      result.failed += 1;
      const code = ticket?.details?.error || "unknown_ticket_error";
      const msg = ticket?.message
        ? String(ticket.message)
            .split(tokenList[i])
            .join(maskToken(tokenList[i]))
        : "no message";
      console.error(
        `[Push] Ticket error (${code}): ${msg} [token ${maskToken(tokenList[i])}]`,
      );
      if (code === "DeviceNotRegistered") {
        result.invalidTokens += 1;
        await removePushToken(tokenList[i], toUser);
      }
    }
  }

  result.success = result.accepted > 0;
  result.delivery = result.success ? "accepted_by_expo" : "not_accepted";
  console.log(
    `[Push] Expo result: attempted=${result.attempted}, accepted=${result.accepted}, failed=${result.failed}, invalid=${result.invalidTokens}`,
  );

  // Collect receipts a few minutes later. All failures are logged, never thrown.
  scheduleReceiptCollection(result.ticketIds, tokenList, toUser);
  return result;
};

const scheduleReceiptCollection = (ticketIds, tokenList, toUser) => {
  if (!ticketIds.length) return;
  const timer = setTimeout(async () => {
    try {
      const idToToken = new Map(ticketIds.map((id, i) => [id, tokenList[i]]));
      for (const ids of chunk(ticketIds, RECEIPT_CHUNK_SIZE)) {
        const receipts = await expo.getPushNotificationReceiptsAsync(ids);
        for (const [receiptId, receipt] of Object.entries(receipts)) {
          if (receipt.status === "ok") continue;
          const token = idToToken.get(receiptId);
          const details = receipt?.details?.error;
          const safeMsg = receipt?.message
            ? String(receipt.message)
                .split(token || "")
                .join(token ? maskToken(token) : "[token]")
            : "none";
          console.error(
            `[Push] Receipt error ticket=${receiptId} token=${token ? maskToken(token) : "unknown"} status=${receipt.status} details=${details || "none"} message=${safeMsg}`,
          );
          if (details === "DeviceNotRegistered" && token) {
            await removePushToken(token, toUser);
          }
        }
      }
    } catch (error) {
      console.error(
        "[Push] Receipt collection failed:",
        error.message || error,
      );
    }
  }, RECEIPT_DELAY_MS);
  if (typeof timer.unref === "function") timer.unref();
};

/**
 * Convenience wrapper: fetch a user, collect their tokens and send.
 * Never throws; returns the push result or null when nothing was sent.
 */
const sendPushToUser = async (userId, title, body, data = {}) => {
  try {
    if (!userId) return null;
    const user = await User.findById(userId)
      .select("expoPushToken expoPushTokens")
      .lean();
    if (!user) return null;
    const tokens = collectExpoPushTokens(user);
    if (tokens.length === 0) return null;
    return await sendPushNotification(tokens, title, body, data, { userId });
  } catch (error) {
    console.error("[Push] sendPushToUser failed:", error.message || error);
    return null;
  }
};

module.exports = {
  CHUNK_SIZE,
  collectExpoPushTokens,
  sendPushNotification,
  sendPushToUser,
  maskToken,
};
