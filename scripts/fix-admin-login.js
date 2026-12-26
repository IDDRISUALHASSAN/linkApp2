require("dotenv").config();
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const User = require("../model/user");
const { normalizePhoneNumber } = require("../services/mnotifyOtp");

const PHONE = process.env.ADMIN_PHONE;
const PASSWORD = process.env.ADMIN_PASSWORD;

if (!PHONE || !PASSWORD) {
  console.error("ADMIN_PHONE and ADMIN_PASSWORD must be set in the environment.");
  process.exit(1);
}

(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    const normalizedPhone = normalizePhoneNumber(PHONE);
    if (!normalizedPhone) {
      throw new Error("ADMIN_PHONE is not a valid phone number");
    }

    const user = await User.findOne({ PhoneNumber: normalizedPhone });
    if (!user) {
      throw new Error(`Admin account not found for ${normalizedPhone}`);
    }

    user.password = await bcrypt.hash(PASSWORD, 10);
    user.role = "admin";
    user.status = "active";
    user.suspendedUntil = null;
    await user.save();

    console.log(`Admin password reset for ${normalizedPhone}.`);
  } catch (error) {
    console.error("Admin password reset failed:", error.message || error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
})();
