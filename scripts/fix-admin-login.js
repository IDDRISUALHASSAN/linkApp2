require("dotenv").config();
require("dns").setServers(["8.8.8.8", "1.1.1.1"]);
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const User = require("../model/user");
const { normalizePhoneNumber } = require("../services/mnotifyOtp");

const PHONE = process.argv[2] || "+233550554128";
const PASSWORD = process.argv[3] || "8050021";

const run = async () => {
  const normalized = normalizePhoneNumber(PHONE);
  if (!normalized) {
    console.error("Invalid phone");
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  const user = await User.findOne({ PhoneNumber: normalized });
  console.log(
    "Lookup:",
    normalized,
    "->",
    user
      ? `FOUND name=${user.name} role=${user.role} status=${user.status} suspendedUntil=${user.suspendedUntil}`
      : "NOT FOUND",
  );
  // Also try alternate normalizations
  if (!user) {
    const alt = await User.find({ PhoneNumber: { $regex: /550554128$/ } })
      .select("PhoneNumber role status name")
      .lean();
    console.log("Regex fallback matches:", JSON.stringify(alt));
  } else {
    // Reset password correctly (hashed) and ensure admin/active
    user.password = await bcrypt.hash(PASSWORD, 10);
    user.role = "admin";
    user.status = "active";
    user.suspendedUntil = null;
    user.statusReason = "";
    user.tokenVersion = user.tokenVersion || 0;
    await user.save();
    console.log(
      "FIXED: password reset to",
      PASSWORD,
      "| role=admin | status=active",
    );
    console.log("Stored hash:", user.password.slice(0, 12) + "...");
    console.log(
      "bcrypt verify:",
      await bcrypt.compare(PASSWORD, user.password),
    );
  }
  await mongoose.disconnect();
};
run().catch((e) => {
  console.error(e);
  process.exit(1);
});
