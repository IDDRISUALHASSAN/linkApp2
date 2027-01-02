const mongoose = require("mongoose");
const DAILY_OTP_REQUEST_LIMIT = 3;

const userSchema = new mongoose.Schema(
  {
    name: { type: String, default: "" },
    username: { type: String, default: "", trim: true },
    bio: { type: String, default: "", maxlength: 160 },
    PhoneNumber: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    otp: { type: String },
    otpExpires: { type: Date },
    lastOtpSent: { type: Date },
    otpPurpose: { type: String },
    otpPhoneNumber: { type: String },
    otpRequestDay: { type: String, default: null },
    otpRequestCount: { type: Number, default: 0, min: 0 },
    isVerified: { type: Boolean, default: false },
    online: { type: Boolean, default: false },
    lastSeen: { type: Date, default: null },
    // FCM registration tokens for the user's active devices.
    fcmToken: { type: String, default: "" },
    fcmTokens: { type: [String], default: [] },
    // Legacy Expo fields are retained only during client migration and are not sent.
    expoPushToken: { type: String, default: "" },
    expoPushTokens: { type: [String], default: [] },
    profilePic: { type: String, default: "" },
    experience: { type: String, default: "" },
    skills: { type: [String], default: [] },
    followersCount: { type: Number, default: 0 },
    followingCount: { type: Number, default: 0 },
    isPrivate: { type: Boolean, default: false },
    commentPermission: {
      type: String,
      enum: ["everyone", "followers", "none"],
      default: "everyone",
    },
    messagePermission: {
      type: String,
      enum: ["everyone", "followers", "none"],
      default: "everyone",
    },
    // Who is allowed to open an inquiry (DM request) with this user
    inquiryPermission: {
      type: String,
      enum: ["everyone", "followers", "none"],
      default: "everyone",
    },
    notificationPrefs: {
      all: { type: Boolean, default: true },
      likes: { type: Boolean, default: true },
      comments: { type: Boolean, default: true },
      follows: { type: Boolean, default: true },
      messages: { type: Boolean, default: true },
      inquiries: { type: Boolean, default: true },
    },
    blockedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    // Admin / moderation
    // platform-level roles only; group admins are stored in GroupMember, never here.
    role: {
      type: String,
      enum: ["user", "moderator", "admin"],
      default: "user",
    },
    adminRole: {
      type: String,
      enum: ["super_admin", "moderator", "support_admin", null],
      default: null,
      index: true,
    },
    // Granular platform-admin permissions. Super Admin implicitly holds all.
    adminPermissions: {
      type: [String],
      default: [],
    },
    adminDeactivated: { type: Boolean, default: false },
    lastLoginAt: { type: Date, default: null },
    loginHistory: [
      {
        _id: false,
        at: { type: Date, default: Date.now },
        ip: { type: String, default: "" },
        userAgent: { type: String, default: "" },
        success: { type: Boolean, default: true },
      },
    ],
    status: {
      type: String,
      enum: ["active", "suspended", "banned"],
      default: "active",
    },
    suspendedUntil: { type: Date, default: null },
    statusReason: { type: String, default: "" },
    // Admin 2FA: short-lived admin token + OTP step
    adminOtp: { type: String },
    adminOtpExpires: { type: Date },
    adminOtpAttempts: { type: Number, default: 0 },
    tokenVersion: { type: Number, default: 0 },
  },
  { timestamps: true },
);

userSchema.statics.reserveOtpRequest = async function (userId, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const reset = await this.updateOne(
    { _id: userId, otpRequestDay: { $ne: today } },
    { $set: { otpRequestDay: today, otpRequestCount: 1 } },
  );
  if (reset.modifiedCount === 1) return true;

  const increment = await this.updateOne(
    {
      _id: userId,
      otpRequestDay: today,
      otpRequestCount: { $lt: DAILY_OTP_REQUEST_LIMIT },
    },
    { $inc: { otpRequestCount: 1 } },
  );
  return increment.modifiedCount === 1;
};

module.exports = mongoose.model("User", userSchema);
