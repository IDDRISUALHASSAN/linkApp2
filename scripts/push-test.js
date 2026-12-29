// Send a test push to one user and print the receipt result.
// Usage: node scripts/push-test.js <userId> [--wait]
//   --wait : also wait for and print Expo delivery receipts immediately
//            (normally receipts are collected by the server a few minutes later)

require("dotenv").config();
const mongoose = require("mongoose");
const User = require("../model/user");
const { Expo } = require("expo-server-sdk");
const {
  collectExpoPushTokens,
  sendPushNotification,
  maskToken,
} = require("../services/push");

const RECEIPT_DELAY_MS =
  Number(process.env.EXPO_RECEIPT_DELAY_MS) || 3 * 60 * 1000;

const run = async () => {
  const userId = process.argv[2];
  const waitFlag = process.argv.includes("--wait");
  if (!userId) {
    throw new Error("Usage: node scripts/push-test.js <userId> [--wait]");
  }
  await mongoose.connect(process.env.MONGO_URI);

  const user = await User.findById(userId)
    .select(
      "name PhoneNumber expoPushToken expoPushTokens notificationPrefs online lastSeen",
    )
    .lean();
  if (!user) throw new Error("User not found");

  const tokens = collectExpoPushTokens(user);
  console.log({
    userId: String(user._id),
    name: user.name,
    online: user.online,
    tokenCount: tokens.length,
    tokens: tokens.map(maskToken),
    notificationPrefs: user.notificationPrefs,
  });

  if (tokens.length === 0) {
    console.log(
      "No valid Expo push tokens registered for this user. Nothing to send.",
    );
    await mongoose.disconnect();
    return;
  }

  const result = await sendPushNotification(
    tokens,
    "Test push",
    "Push test ping",
    { type: "push_test" },
    { userId: user._id },
  );
  console.log("Push result:", result);

  if (waitFlag && result.ticketIds.length > 0) {
    const expo = new Expo();
    console.log(`Waiting ${RECEIPT_DELAY_MS / 1000}s for receipts...`);
    await new Promise((r) => setTimeout(r, RECEIPT_DELAY_MS));
    const receipts = await expo.getPushNotificationReceiptsAsync(
      result.ticketIds,
    );
    for (const [id, receipt] of Object.entries(receipts)) {
      if (receipt.status === "ok") {
        console.log(`Receipt ${id}: OK`);
      } else {
        console.log(
          `Receipt ${id}: FAILED status=${receipt.status} details=${receipt?.details?.error || "none"} message=${receipt?.message || "none"}`,
        );
      }
    }
  } else {
    console.log(
      `Ticket IDs: ${JSON.stringify(result.ticketIds)} — check receipts in ${RECEIPT_DELAY_MS / 60000} min via the server log or rerun with --wait.`,
    );
  }

  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error("Push test failed:", error.message || error);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exitCode = 1;
});
