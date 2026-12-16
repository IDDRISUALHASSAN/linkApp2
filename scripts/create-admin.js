require("dotenv").config();
require("dns").setServers(["8.8.8.8", "1.1.1.1"]);
const mongoose = require("mongoose");
const readline = require("readline");
const User = require("../model/user");
const { normalizePhoneNumber } = require("../services/mnotifyOtp");

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((r) => rl.question(q, r));

const run = async () => {
  const phoneArg = process.argv[2];
  const phone = phoneArg
    ? phoneArg.trim()
    : (await ask("Phone number of existing user to promote to admin: ")).trim();
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) {
    console.error("Invalid phone number");
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  const user = await User.findOne({ PhoneNumber: normalized });
  if (!user) {
    console.error("User not found:", normalized);
    process.exit(1);
  }
  user.role = "admin";
  user.status = "active";
  user.suspendedUntil = null;
  user.statusReason = "";
  await user.save();
  console.log(`Promoted ${user.name} (${user.PhoneNumber}) to admin. _id=${user._id}`);
  await mongoose.disconnect();
  rl.close();
};

run().catch((e) => {
  console.error(e);
  process.exit(1);
});