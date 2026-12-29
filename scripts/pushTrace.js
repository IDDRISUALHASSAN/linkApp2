// Send one explicit push trace via services/push.js (Expo). Refuses to broadcast.
require("dotenv").config();
require("dns").setServers(["8.8.8.8", "1.1.1.1"]);
const mongoose = require("mongoose");
const User = require("../model/user");
const Notification = require("../model/notification");
const {
  collectExpoPushTokens,
  sendPushNotification,
} = require("../services/push");

const run = async () => {
  const userId = process.env.PUSH_TRACE_USER_ID;
  if (!userId) {
    throw new Error("Set PUSH_TRACE_USER_ID to one user id; broadcast tracing is disabled");
  }

  await mongoose.connect(process.env.MONGO_URI);
  const user = await User.findById(userId)
    .select("name PhoneNumber expoPushToken expoPushTokens notificationPrefs online lastSeen")
    .lean();
  if (!user) throw new Error("Trace user not found");

  const tokens = collectExpoPushTokens(user);
  console.log({
    userId: String(user._id),
    online: user.online,
    tokenCount: tokens.length,
    notificationPrefs: user.notificationPrefs,
  });

  if (tokens.length === 0) {
    console.log("No Expo push tokens registered for this user");
  } else {
    const result = await sendPushNotification(
      tokens,
      "Trace test",
      "Push trace ping",
      { type: "trace_test" },
      { userId: user._id },
    );
    console.log("Push result:", result);
  }

  console.log(`Total notifications stored: ${await Notification.countDocuments({})}`);
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error("Push trace failed:", error.message || error);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exitCode = 1;
});
