require("dotenv").config();
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const User = require("../model/user");
const { normalizePhoneNumber } = require("../services/mnotifyOtp");

const PHONE = "+233550554128";
const PASSWORD = "SI_SECRET_PASSWORD_83CWA9YB";

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const user = await User.findOne({ PhoneNumber: normalizePhoneNumber(PHONE) });
  if (!user) {
    console.error("not found");
    process.exit(1);
  }
  user.password = await bcrypt.hash(PASSWORD, 10);
  user.role = "admin";
  user.status = "active";
  user.suspendedUntil = null;
  await user.save();
  console.log(
    "Password reset. verify:",
    await bcrypt.compare(PASSWORD, user.password),
  );
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
