// Run only after every mobile client has migrated to FCM.
require("dotenv").config();
const mongoose = require("mongoose");
const User = require("../model/user");

const run = async () => {
  if (process.env.CONFIRM_CLEAR_EXPO_TOKENS !== "1") {
    throw new Error("Set CONFIRM_CLEAR_EXPO_TOKENS=1 to clear legacy Expo tokens");
  }
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required");

  await mongoose.connect(process.env.MONGO_URI);
  const result = await User.updateMany(
    {},
    { $set: { expoPushToken: "", expoPushTokens: [] } },
  );
  console.log(`Cleared legacy Expo tokens from ${result.modifiedCount} users`);
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error("Legacy token cleanup failed:", error.message || error);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exitCode = 1;
});
