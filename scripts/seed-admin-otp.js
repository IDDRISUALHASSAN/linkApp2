require("dotenv").config();
const mongoose = require("mongoose");
const User = require("../model/user");
const { normalizePhoneNumber } = require("../services/mnotifyOtp");

const PHONE = "+233550554128";
const OTP = "123456";

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const user = await User.findOne({ PhoneNumber: normalizePhoneNumber(PHONE) });
  user.adminOtp = OTP;
  user.adminOtpExpires = new Date(Date.now() + 5 * 60 * 1000);
  user.adminOtpAttempts = 0;
  await user.save();
  console.log("Seeded OTP", OTP, "expires in 5 min for", user.PhoneNumber);
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
