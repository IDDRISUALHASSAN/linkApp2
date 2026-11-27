// Send one explicit FCM trace push. This script intentionally refuses to broadcast.
require("dotenv").config();
require("dns").setServers(["8.8.8.8", "1.1.1.1"]);
const mongoose = require("mongoose");
const User = require("../model/user");
const Notification = require("../model/notification");
const { getFcmTokens, sendFcmNotification } = require("../notificationHelper");

const run = async () => {
  const userId = process.env.PUSH_TRACE_USER_ID;
  if (!userId) {
    throw new Error("Set PUSH_TRACE_USER_ID to one user id; broadcast tracing is disabled");
  }

  await mongoose.connect(process.env.MONGO_URI);
  const user = await User.findById(userId)
    .select("name PhoneNumber fcmToken fcmTokens notificationPrefs online lastSeen")
    .lean();
  if (!user) throw new Error("Trace user not found");

  const tokens = getFcmTokens(user);
  console.log({
    userId: String(user._id),
    online: user.online,
    tokenCount: tokens.length,
    notificationPrefs: user.notificationPrefs,
  });

  if (tokens.length === 0) {
    console.log("No FCM tokens registered for this user");
  } else {
    const result = await sendFcmNotification(
      tokens,
      "Trace test",
      "Push trace ping",
      { type: "trace_test" },
      { userId: user._id },
    );
    console.log("FCM result:", result);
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
