const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { createUserToken, verifyBearerToken } = require("../services/authToken");
const User = require("../model/user");
const Message = require("../model/message");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const cloudinary = require("./../cloudinary");
const rateLimit = require("../middleware/rateLimit");
const {
  generateOtp,
  sendSmsOtp,
  verifyOtp,
  normalizePhoneNumber,
} = require("../services/mnotifyOtp");
const {
  buildPhoneNumberMatchPatterns,
  findUserByPhoneNumber,
} = require("../services/phoneNumberLookup");
const message = require("../model/message");
const { time } = require("console");
const {
  clearFcmToken,
} = require("../notificationHelper");
const {
  collectExpoPushTokens,
  sendPushNotification,
  sendPushToUser,
} = require("../services/push");

let pendingUsers = {};
const router = express.Router();
const signupOtpLimiter = rateLimit(60 * 1000, 5);
const passwordResetOtpLimiter = rateLimit(60 * 1000, 3);
const passwordResetVerifyLimiter = rateLimit(60 * 1000, 5);
const pushTokenLimiter = rateLimit(60 * 1000, 30);

const sendSignupOtp = async (user) => {
  const allowed = await User.reserveOtpRequest(user._id);
  if (!allowed) {
    const error = new Error("You can request a maximum of 3 OTPs per day.");
    error.statusCode = 429;
    throw error;
  }

  const otp = generateOtp();
  const providerResponse = await sendSmsOtp(user.PhoneNumber, otp);

  user.otp = otp;
  user.otpPurpose = "signup";
  user.otpPhoneNumber = user.PhoneNumber;
  user.otpExpires = new Date(Date.now() + 5 * 60 * 1000);
  user.lastOtpSent = new Date();
  await user.save();

  console.info("mNotify accepted signup OTP request:", {
    code: providerResponse.code,
    message: providerResponse.message,
  });
};

// middleware: protect user routes
const authMiddleware = async (req, res, next) => {
  try {
    const { decoded, error } = verifyBearerToken(req.headers.authorization);
    if (error === "missing") {
      return res
        .status(401)
        .json({ success: false, message: "No token provided" });
    }
    if (error) {
      return res.status(401).json({ success: false, message: "Invalid token" });
    }

    const user = await User.findById(decoded.id).select("tokenVersion").lean();
    if (!user) {
      return res
        .status(401)
        .json({ success: false, message: "Invalid token" });
    }

    const tokenVersion = Number.isInteger(decoded.tokenVersion)
      ? decoded.tokenVersion
      : 0;
    if ((user.tokenVersion || 0) !== tokenVersion) {
      return res
        .status(401)
        .json({ success: false, message: "Session expired" });
    }

    req.userId = decoded.id;
    req.tokenVersion = tokenVersion;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: "Invalid token" });
  }
};

// ðŸ”¹ Signup â†’ create user in DB with OTP
router.post("/signup", async (req, res) => {
  try {
    const { name, PhoneNumber, password } = req.body;

    if (!name || !PhoneNumber || !password) {
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }

    const normalizedPhone = normalizePhoneNumber(PhoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({
        success: false,
        message: "Invalid phone number format. Use international format (e.g., +233XXXXXXXXX)",
      });
    }

    // Check if user already exists (with normalized phone)
    const existing = await User.findOne({ PhoneNumber: normalizedPhone });

    if (existing) {
      if (existing.isVerified) {
        return res.status(400).json({
          success: false,
          message: "Phone already registered",
        });
      }

      const now = Date.now();
      if (existing.lastOtpSent && now - existing.lastOtpSent < 60 * 1000) {
        const waitSeconds = Math.ceil(
          (60 * 1000 - (now - existing.lastOtpSent)) / 1000,
        );
        return res.status(429).json({
          success: false,
          message: `Please wait ${waitSeconds}s before requesting another OTP.`,
          userId: existing._id,
          pendingVerification: true,
        });
      }

      try {
        await sendSignupOtp(existing);
      } catch (error) {
        if (error.statusCode === 429) {
          return res.status(429).json({
            success: false,
            message: error.message,
            userId: existing._id,
            pendingVerification: true,
          });
        }
        console.error("Signup SMS OTP failed:", error.message);
        return res.status(502).json({
          success: false,
          message: "Could not send the verification SMS. Please try again.",
          userId: existing._id,
          pendingVerification: true,
        });
      }

      return res.json({
        success: true,
        message:
          "mNotify accepted the OTP request; delivery to your phone is still pending.",
        userId: existing._id,
        pendingVerification: true,
        deliveryStatus: "processing",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const newUser = new User({
      name,
      PhoneNumber: normalizedPhone,
      password: hashedPassword,
      isVerified: false,
    });

    await newUser.save();

    try {
      await sendSignupOtp(newUser);
    } catch (error) {
      if (error.statusCode === 429) {
        return res.status(429).json({
          success: false,
          message: error.message,
          userId: newUser._id,
          pendingVerification: true,
        });
      }
      console.error("Signup SMS OTP failed:", error.message);
      return res.status(502).json({
        success: false,
        message:
          "Account created, but mNotify could not accept the verification SMS request. Please retry signup or use resend OTP.",
        userId: newUser._id,
        pendingVerification: true,
      });
    }

    res.json({
      success: true,
      message:
        "mNotify accepted the OTP request; delivery to your phone is still pending.",
      userId: newUser._id,
      deliveryStatus: "processing",
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post("/verify", signupOtpLimiter, async (req, res) => {
  try {
    const { userId, otp } = req.body;
    if (!userId || !otp) {
      return res
        .status(400)
        .json({ success: false, message: "userId and otp are required" });
    }
    const user = await User.findById(userId);
    if (!user)
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    if (user.isVerified)
      return res.json({ success: false, message: "Already verified" });
    if (!user.otpExpires || user.otpExpires < Date.now()) {
      return res.status(400).json({ success: false, message: "OTP expired" });
    }

    if (
      user.otpPurpose !== "signup" ||
      user.otpPhoneNumber !== user.PhoneNumber ||
      !verifyOtp(otp, user.otp)
    ) {
      return res.status(400).json({ success: false, message: "Invalid OTP" });
    }

    user.isVerified = true;
    user.otp = null;
    user.otpPurpose = null;
    user.otpPhoneNumber = null;
    user.otpExpires = null;
    await user.save();
    res.json({ success: true, message: "Account verified, you can login now" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

//  Resend OTP (refined version)
router.post("/resend-otp", async (req, res) => {
  try {
    const { PhoneNumber } = req.body;

    if (!PhoneNumber) {
      return res.status(400).json({
        success: false,
        message: "Phone number is required",
      });
    }

    const normalizedPhone = normalizePhoneNumber(PhoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({
        success: false,
        message: "Invalid phone number format",
      });
    }

    // Find user by phone
    const user = await User.findOne({ PhoneNumber: normalizedPhone });
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    if (user.isVerified) {
      return res
        .status(400)
        .json({ success: false, message: "Account already verified" });
    }

    // Check if user has recently requested a resend (to prevent abuse)
    const now = Date.now();
    if (user.lastOtpSent && now - user.lastOtpSent < 60 * 1000) {
      const waitSeconds = Math.ceil(
        (60 * 1000 - (now - user.lastOtpSent)) / 1000,
      );
      return res.status(429).json({
        success: false,
        message: `Please wait ${waitSeconds}s before requesting another OTP.`,
      });
    }

    try {
      await sendSignupOtp(user);
    } catch (error) {
      if (error.statusCode === 429) {
        return res.status(429).json({ success: false, message: error.message });
      }
      console.error("Resend SMS OTP failed:", error.message);
      return res.status(502).json({
        success: false,
        message: "Could not send the verification SMS. Please try again.",
      });
    }

    res.json({
      success: true,
      message:
        "mNotify accepted the OTP request; delivery to your phone is still pending.",
      deliveryStatus: "processing",
    });
  } catch (err) {
    console.error("Resend OTP Error:", err);
    res.status(500).json({
      success: false,
      message: "Server error, please try again",
      error: err.message,
    });
  }
});

//  Login
router.post("/login", async (req, res) => {
  try {
    const { PhoneNumber, password } = req.body;
    if (!PhoneNumber || !password) {
      return res.status(400).json({
        success: false,
        message: "Phone number and password required",
      });
    }
    const normalizedPhone = normalizePhoneNumber(PhoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({
        success: false,
        message: "Invalid phone number format",
      });
    }
    const user = await User.findOne({ PhoneNumber: normalizedPhone });
    if (!user)
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    if (!user.isVerified)
      return res
        .status(403)
        .json({ success: false, message: "Account not verified" });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch)
      return res
        .status(400)
        .json({ success: false, message: "Invalid credentials" });

    const token = createUserToken(user);
    res.json({ success: true, token, userId: user._id });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ðŸ”¹ Change Password
router.post("/change-password", authMiddleware, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;
    const user = await User.findById(req.userId);
    if (!user)
      return res
        .status(404)
        .json({ success: false, message: "User not found" });

    const isMatch = await bcrypt.compare(oldPassword, user.password);
    if (!isMatch)
      return res
        .status(400)
        .json({ success: false, message: "Old password is incorrect" });

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();
    res.json({ success: true, message: "Password changed successfully" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Request password reset via SMS OTP
router.post("/resetpassword", passwordResetOtpLimiter, async (req, res) => {
  try {
    const { PhoneNumber } = req.body;

    if (!PhoneNumber) {
      return res.status(400).json({
        success: false,
        message: "Phone number is required",
      });
    }

    const normalizedPhone = normalizePhoneNumber(PhoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({
        success: false,
        message: "Invalid phone number format",
      });
    }

    const user = await User.findOne({ PhoneNumber: normalizedPhone });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const now = Date.now();
    if (user.lastOtpSent && now - new Date(user.lastOtpSent).getTime() < 60 * 1000) {
      const waitSeconds = Math.ceil(
        (60 * 1000 - (now - new Date(user.lastOtpSent).getTime())) / 1000,
      );
      return res.status(429).json({
        success: false,
        message: `Please wait ${waitSeconds}s before requesting another OTP.`,
      });
    }

    if (!(await User.reserveOtpRequest(user._id))) {
      return res.status(429).json({
        success: false,
        message: "You can request a maximum of 3 OTPs per day.",
      });
    }

    const otp = generateOtp();
    try {
      await sendSmsOtp(user.PhoneNumber, otp);
    } catch (error) {
      console.error("Password reset SMS OTP failed:", error.message);
      return res.status(502).json({
        success: false,
        message: "Could not send the password reset SMS. Please try again.",
      });
    }

    user.otp = otp;
    user.otpPurpose = "password-reset";
    user.otpPhoneNumber = user.PhoneNumber;
    user.otpExpires = new Date(Date.now() + 5 * 60 * 1000);
    user.lastOtpSent = new Date();
    await user.save();

    res.json({
      success: true,
      message: "Password reset OTP sent by SMS.",
    });
  } catch (err) {
    console.error("Reset Password Error:", err);
    res.status(500).json({
      success: false,
      message: "Server error, please try again",
    });
  }
});

// Verify OTP and reset password
router.post("/verify-reset-otp", passwordResetVerifyLimiter, async (req, res) => {
  try {
    const { PhoneNumber, otp, newPassword } = req.body;

    if (!PhoneNumber || !otp || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }

    const normalizedPhone = normalizePhoneNumber(PhoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({
        success: false,
        message: "Invalid phone number format",
      });
    }

    const user = await User.findOne({ PhoneNumber: normalizedPhone });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Check if OTP matches and not expired
    if (
      user.otpPurpose !== "password-reset" ||
      user.otpPhoneNumber !== normalizedPhone ||
      !user.otpExpires ||
      user.otpExpires < Date.now() ||
      !verifyOtp(otp, user.otp)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid or expired OTP",
      });
    }

    // Hash and save new password
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    user.password = hashedPassword;
    user.otp = null;
    user.otpPurpose = null;
    user.otpPhoneNumber = null;
    user.otpExpires = null;

    await user.save();

    res.json({
      success: true,
      message: "Password reset successful! You can now log in.",
    });
  } catch (err) {
    console.error("Verify OTP Error:", err);
    res.status(500).json({
      success: false,
      message: "Server error, please try again",
    });
  }
});

router.get("/profile", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select(
      "name PhoneNumber profilePic online lastSeen",
    );
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found or token invalid" });
    }
    res.json({ success: true, user, requestedAt: new Date().toISOString() }); // optional: adds timestamp
  } catch (err) {
    console.error("Profile Error:", err); // better debugging
    res.status(500).json({
      success: false,
      message: "Something went wrong, please try again",
    });
  }
});

/// delete message
router.delete("/messages/:id", authMiddleware, async (req, res) => {
  try {
    const messageId = req.params.id;
    // Get logged-in userâ€™s phone number
    const user = await User.findById(req.userId).select("PhoneNumber");
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }
    // Find message
    const message = await Message.findById(messageId);
    if (!message) {
      return res
        .status(404)
        .json({ success: false, message: "Message not found" });
    }
    // Ensure user is sender or receiver
    if (message.from !== user.PhoneNumber && message.to !== user.PhoneNumber) {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }

    // Remove the backing Cloudinary asset (if any) so deleted messages no
    // longer consume storage or stay reachable. Uploaded files live under the
    // "image"/"video"/"raw" resource types; voice notes use "video".
    if (message.cloudinaryPublicId) {
      try {
        await cloudinary.uploader.destroy(message.cloudinaryPublicId, {
          resource_type: message.cloudinaryResourceType || "image",
        });
      } catch (cloudinaryError) {
        // Never block the delete when the asset is already gone / unreachable.
        console.error(
          "Cloudinary asset deletion failed:",
          cloudinaryError?.message || cloudinaryError,
        );
      }
    }

    await Message.findByIdAndDelete(messageId);
    const io = req.app.get("io");
    io?.to(`user:${message.from}`).emit("messageDeleted", String(message._id));
    io?.to(`user:${message.to}`).emit("messageDeleted", String(message._id));
    return res.json({ success: true, message: "Message deleted successfully" });
  } catch (err) {
    console.error("Error deleting message:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ðŸ”¹ Get conversation
router.get("/conversations/:phone", async (req, res) => {
  try {
    const phone = req.params.phone;
    if (!phone)
      return res
        .status(400)
        .json({ success: false, message: "phone required" });

    const conversations = await Message.aggregate([
      { $match: { $or: [{ from: phone }, { to: phone }] } },
      {
        $addFields: {
          other: { $cond: [{ $eq: ["$from", phone] }, "$to", "$from"] },
        },
      },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$other",
          lastMessage: {
            $first: {
              $cond: [
                { $eq: ["$messageType", "audio"] },
                "🎤 Voice message",
                "$text",
              ],
            },
          },
          lastMessageHasFile: {
            $first: {
              $ne: [{ $ifNull: ["$fileUrl", ""] }, ""],
            },
          },
          lastAt: { $first: "$createdAt" },
          lastFrom: { $first: "$from" },
          unreadCount: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$to", phone] }, { $ne: ["$read", true] }] },
                1,
                0,
              ],
            },
          },
        },
      },
      {
        $lookup: {
          from: "users",
          localField: "_id",
          foreignField: "PhoneNumber",
          as: "user",
        },
      },
      {
        $addFields: {
          name: { $arrayElemAt: ["$user.name", 0] },
          online: { $arrayElemAt: ["$user.online", 0] },
          lastSeen: { $arrayElemAt: ["$user.lastSeen", 0] },
        },
      },
      { $addFields: { profilePic: { $arrayElemAt: ["$user.profilePic", 0] } } },
      {
        $project: {
          _id: 0,
          phone: "$_id",
          name: 1,
          online: 1,
          lastSeen: 1,
          lastMessage: 1,
          lastMessageHasFile: 1,
          lastAt: 1,
          lastFrom: 1,
          profilePic: 1,
          unreadCount: 1,
        },
      },
      { $sort: { lastAt: -1 } },
    ]);

    res.json({ success: true, conversations });
  } catch (err) {
    console.error("Error fetching conversations:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// profile picture upload
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadPath = path.join(__dirname, "../uploads/");
    fs.mkdirSync(uploadPath, { recursive: true });
    cb(null, uploadPath);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(
      null,
      file.fieldname + "-" + uniqueSuffix + path.extname(file.originalname),
    );
  },
});

const upload = multer({ storage });

router.post(
  "/profilepic",
  authMiddleware,
  upload.single("picture"),
  async (req, res) => {
    try {
      const user = await User.findById(req.userId);
      if (!user)
        return res
          .status(404)
          .json({ success: false, message: "User not found" });

      // Upload image to Cloudinary
      const result = await cloudinary.uploader.upload(req.file.path, {
        folder: "user_uploads/profile_pics",
      });

      // Save image URL in MongoDB
      user.profilePic = result.secure_url;
      await user.save();

      // Optional: Delete local file
      fs.unlinkSync(req.file.path);

      res.json({
        success: true,
        message: "Profile picture uploaded successfully",
        imageUrl: result.secure_url,
      });
    } catch (err) {
      console.error("Error uploading profile picture:", err);
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// ðŸ”¹ Mark messages as read
router.post("/messages/mark-read", authMiddleware, async (req, res) => {
  try {
    const { from } = req.body;

    if (!from) {
      return res
        .status(400)
        .json({ success: false, message: "Sender is required" });
    }

    const user = await User.findById(req.userId).select("PhoneNumber");
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const messages = await Message.find({
      from,
      to: user.PhoneNumber,
      read: false,
    }).select("_id");

    if (messages.length) {
      const ids = messages.map((m) => m._id);
      const result = await Message.updateMany(
        { _id: { $in: ids } },
        { $set: { read: true, seenAt: new Date(), status: "seen" } },
      );

      const io = req.app.get("io");
      const onlineUsers = req.app.get("onlineUsers") || {};
      const senderPhone = from;
      const recipientSocketId = onlineUsers[senderPhone];
      if (recipientSocketId && io) {
        io.to(recipientSocketId).emit("messageRead", {
          messageIds: ids.map((id) => String(id)),
          status: "seen",
          seenAt: new Date().toISOString(),
        });
      }

      return res.json({ success: true, modifiedCount: result.modifiedCount });
    }

    return res.json({ success: true, modifiedCount: 0 });
  } catch (error) {
    console.error("Mark read error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

const uploadDir = path.join(__dirname, "../uploads");

// Ensure uploads folder exists
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Create new multer storage (do NOT redeclare upload twice)
const fileStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const uniqueName = `file-${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  },
});

const allowedMimeTypes = [
  "image/jpeg",
  "image/png",
  "image/jpg",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/quicktime",
  "application/pdf",
  "text/plain",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
  "application/x-rar-compressed",
  "application/x-7z-compressed",
  "audio/mpeg",
  "audio/mp4",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/aac",
  "audio/mp3",
  "application/octet-stream",
  "image/heic",
  "image/heif",
  "video/mp4",
  "video/webm",
  "video/x-matroska",
  "video/mpeg",
  "video/3gpp",
  "video/3gpp2",
  "video/quicktime",
  "video/x-msvideo",
];

const uploadFile = multer({
  storage: fileStorage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
  fileFilter: (req, file, cb) => {
    if (allowedMimeTypes.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Unsupported file type"));
  },
});

const parseMessageUpload = (req, res, next) => {
  uploadFile.single("file")(req, res, (error) => {
    if (!error) return next();
    const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 415;
    return res.status(status).json({
      success: false,
      message: error.code === "LIMIT_FILE_SIZE" ? "File is too large" : error.message,
    });
  });
};

// ðŸ”¹ Send File (Uploads to Cloudinary)
router.post(
  "/messages/send-file",
  authMiddleware,
  parseMessageUpload,
  async (req, res) => {
    try {
      const { to: rawTo, text, clientId } = req.body;
      const io = req.app.get("io");
      const cleanupUpload = () => {
        if (req.file?.path && fs.existsSync(req.file.path)) {
          fs.unlinkSync(req.file.path);
        }
      };

      if (!rawTo) {
        cleanupUpload();
        return res
          .status(400)
          .json({ success: false, message: "Receiver required" });
      }

      if (!req.file) {
        return res
          .status(400)
          .json({ success: false, message: "File is required" });
      }

      const senderUser = await User.findById(req.userId)
        .select("PhoneNumber _id blockedUsers")
        .lean();
      const to = normalizePhoneNumber(rawTo);
      if (!senderUser || !to) {
        cleanupUpload();
        return res
          .status(400)
          .json({ success: false, message: "A valid receiver is required" });
      }
      const from = normalizePhoneNumber(senderUser.PhoneNumber);
      const receiverUser = await findUserByPhoneNumber(
        User,
        to,
        "_id blockedUsers messagePermission",
      );
      if (!receiverUser) {
        cleanupUpload();
        return res
          .status(404)
          .json({ success: false, message: "Recipient was not found" });
      }

      if (clientId) {
        const existing = await Message.findOne({ from, clientId }).lean();
        if (existing) {
          cleanupUpload();
          return res.json({ success: true, message: existing, duplicate: true });
        }
      }
      if (senderUser && receiverUser) {
        const blocked = (senderUser.blockedUsers || []).some((id) => String(id) === String(receiverUser._id)) ||
          (receiverUser.blockedUsers || []).some((id) => String(id) === String(senderUser._id));
        if (blocked) {
          cleanupUpload();
          return res.status(403).json({ success: false, message: "Not allowed" });
        }
        const perm = receiverUser.messagePermission || "everyone";
        if (perm === "none") {
          cleanupUpload();
          return res.status(403).json({ success: false, message: "Not allowed" });
        }
        if (perm === "followers") {
          // Existing conversations always allow replies — the permission only
          // gates starting a NEW chat.
          const hasHistory = await Message.exists({
            $or: [
              { from, to },
              { from: to, to: from },
            ],
          });
          if (!hasHistory) {
            const Follow = require("../model/follow");
            const follows = await Follow.findOne({ follower: senderUser._id, following: receiverUser._id }).lean();
            if (!follows) {
              cleanupUpload();
              return res.status(403).json({ success: false, message: "Not allowed" });
            }
          }
        }
      }

      const resourceType =
        req.file.mimetype.startsWith("image/")
          ? "image"
          : req.file.mimetype.startsWith("video/")
          ? "video"
          : "raw";

      const uploadResult = await cloudinary.uploader.upload(req.file.path, {
        folder: "user_uploads/files",
        resource_type: resourceType,
        access_mode: "public",
        type: "upload",
      });

      fs.unlinkSync(req.file.path);

      const newMessage = new Message({
        from,
        to,
        text: text || `📎 ${req.file.originalname}`,
        clientId: clientId || undefined,
        fileUrl: uploadResult.secure_url,
        fileType: req.file.mimetype,
        fileName: req.file.originalname,
        fileSize: req.file.size,
        cloudinaryPublicId: uploadResult.public_id,
        cloudinaryResourceType: resourceType,
      });

      await newMessage.save();
      console.log(`[File] Saved file message from ${from} to ${to}`);

      const onlineUsers = req.app.get("onlineUsers");
      const appStateMap = req.app.get("appState");
      const activeChats = req.app.get("activeChats");

      // Deliver in real time via Socket.IO when the recipient has a connected socket.
      if (onlineUsers && onlineUsers[to]) {
        const deliveredAt = new Date();
        newMessage.status = "delivered";
        newMessage.deliveredAt = deliveredAt;
        await newMessage.save();
        io.to(onlineUsers[to]).emit("message", newMessage);
        io.to(onlineUsers[to]).emit("notification", {
          from,
          message: text || "Sent a file",
          time: Date.now(),
        });
        console.log(`[File] Socket delivered to ${to}`);
      } else {
        console.log(`[File] ${to} has no active socket`);
      }

      // Send push notification unless the recipient is in the foreground viewing this chat
      const recipientIsViewingChat =
        appStateMap &&
        activeChats &&
        appStateMap[to] === "active" &&
        activeChats[to] === from;

      if (!recipientIsViewingChat) {
        try {
          const receiver = await findUserByPhoneNumber(
            User,
            to,
            "_id expoPushToken expoPushTokens notificationPrefs",
          );
          const prefs = receiver?.notificationPrefs || {};
          if (prefs.all === false || prefs.messages === false) {
            console.log(`[File] Push disabled by preferences for ${to}`);
          } else if (receiver?._id) {
            console.log(`[File] Sending push notification to ${to}`);
            const pushResult = await sendPushToUser(
              receiver._id,
              "New file",
              "You received a new file",
              { type: "file_message", from, to, senderId: from },
            );
            console.log(
              `[File] Push result for ${to}:`,
              pushResult ? pushResult.delivery : "no_push_token",
            );
          } else {
            console.log(`[File] No push token stored for ${to} — push skipped`);
          }
        } catch (pushError) {
          console.error(`[File] Push failed for ${to}:`, pushError.message || pushError);
        }
      } else {
        console.log(
          `[File] ${to} is actively viewing this chat â€” skipping push`,
        );
      }

      const serializedMessage = newMessage.toObject();
      const senderSocketId = onlineUsers?.[from];
      if (senderSocketId) {
        io?.to(senderSocketId).emit("messageSent", serializedMessage);
      }

      return res.json({
        success: true,
        message: serializedMessage,
      });
    } catch (err) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      console.error("send-file error:", err);
      res.status(500).json({
        success: false,
        message: err.message || "Server error while uploading file",
      });
    }
  },
);

// ðŸŽ¤ Send Voice Message (Uploads audio to Cloudinary)
const AUDIO_MIME_TYPES = [
  "audio/mp4", // m4a recorded by expo-audio
  "audio/aac",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/ogg",
  "audio/webm",
  "audio/x-m4a",
  "audio/m4a",
];
const AUDIO_MAX_BYTES = 15 * 1024 * 1024; // 15MB (~5min of m4a at high quality)
const MAX_AUDIO_DURATION_SECONDS = 300;

// Multer disk storage dedicated to voice notes — same uploads/ folder pattern
// as send-file, with audio-only filtering and a tighter size limit.
const audioStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || ".m4a";
    const uniqueName = `voice-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    cb(null, uniqueName);
  },
});

const uploadAudio = multer({
  storage: audioStorage,
  limits: { fileSize: AUDIO_MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const mimetype = (file.mimetype || "").toLowerCase();
    if (AUDIO_MIME_TYPES.includes(mimetype)) return cb(null, true);
    // Some Android builds report audio recordings as octet-stream; fall back to
    // the file extension before rejecting.
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (
      mimetype === "application/octet-stream" &&
      [".m4a", ".aac", ".mp3", ".wav", ".mp4", ".3gp", ".ogg", ".webm"].includes(ext)
    ) {
      return cb(null, true);
    }
    cb(new Error("Unsupported audio type"));
  },
});

const parseAudioUpload = (req, res, next) => {
  uploadAudio.single("file")(req, res, (error) => {
    if (!error) return next();
    const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 415;
    return res.status(status).json({
      success: false,
      message:
        error.code === "LIMIT_FILE_SIZE"
          ? "Voice message is too large"
          : error.message || "Unsupported audio type",
    });
  });
};

router.post(
  "/messages/send-audio",
  authMiddleware,
  rateLimit(60 * 1000, 30),
  parseAudioUpload,
  async (req, res) => {
    try {
      const { to: rawTo, clientId, duration } = req.body;
      const io = req.app.get("io");
      const cleanupUpload = () => {
        if (req.file?.path && fs.existsSync(req.file.path)) {
          fs.unlinkSync(req.file.path);
        }
      };

      if (!rawTo) {
        cleanupUpload();
        return res
          .status(400)
          .json({ success: false, message: "Receiver required" });
      }

      if (!req.file) {
        return res
          .status(400)
          .json({ success: false, message: "Audio file is required" });
      }

      // Clamp the client-provided duration to a sane range.
      const parsedDuration = Number(duration);
      const audioDuration =
        Number.isFinite(parsedDuration) && parsedDuration > 0
          ? Math.min(Math.round(parsedDuration * 10) / 10, MAX_AUDIO_DURATION_SECONDS)
          : null;

      // req.userId comes from authMiddleware — the sender identity is never
      // taken from the request body, so a user cannot send as someone else.
      const senderUser = await User.findById(req.userId)
        .select("PhoneNumber _id blockedUsers name username")
        .lean();
      const to = normalizePhoneNumber(rawTo);
      if (!senderUser || !to) {
        cleanupUpload();
        return res
          .status(400)
          .json({ success: false, message: "A valid receiver is required" });
      }
      const from = normalizePhoneNumber(senderUser.PhoneNumber);
      const receiverUser = await findUserByPhoneNumber(
        User,
        to,
        "_id blockedUsers messagePermission",
      );
      if (!receiverUser) {
        cleanupUpload();
        return res
          .status(404)
          .json({ success: false, message: "Recipient was not found" });
      }

      // Idempotency: same clientId from the same sender returns the saved copy.
      if (clientId) {
        const existing = await Message.findOne({ from, clientId }).lean();
        if (existing) {
          cleanupUpload();
          return res.json({ success: true, message: existing, duplicate: true });
        }
      }

      if (senderUser && receiverUser) {
        const blocked =
          (senderUser.blockedUsers || []).some((id) => String(id) === String(receiverUser._id)) ||
          (receiverUser.blockedUsers || []).some((id) => String(id) === String(senderUser._id));
        if (blocked) {
          cleanupUpload();
          return res.status(403).json({ success: false, message: "Not allowed" });
        }
        const perm = receiverUser.messagePermission || "everyone";
        if (perm === "none") {
          cleanupUpload();
          return res.status(403).json({ success: false, message: "Not allowed" });
        }
        if (perm === "followers") {
          const hasHistory = await Message.exists({
            $or: [
              { from, to },
              { from: to, to: from },
            ],
          });
          if (!hasHistory) {
            const Follow = require("../model/follow");
            const follows = await Follow.findOne({
              follower: senderUser._id,
              following: receiverUser._id,
            }).lean();
            if (!follows) {
              cleanupUpload();
              return res.status(403).json({ success: false, message: "Not allowed" });
            }
          }
        }
      }

      // Audio lives under Cloudinary's "video" resource type (audio files are
      // served through the video pipeline).
      const uploadResult = await cloudinary.uploader.upload(req.file.path, {
        folder: "user_uploads/voice_notes",
        resource_type: "video",
        access_mode: "public",
        type: "upload",
      });

      cleanupUpload();

      const newMessage = new Message({
        from,
        to,
        text: "",
        clientId: clientId || undefined,
        messageType: "audio",
        fileUrl: uploadResult.secure_url,
        fileType: req.file.mimetype,
        fileName: req.file.originalname,
        fileSize: req.file.size,
        audioDuration,
        cloudinaryPublicId: uploadResult.public_id,
        cloudinaryResourceType: "video",
      });

      await newMessage.save();
      console.log(`[Audio] Saved voice message from ${from} to ${to}`);

      const onlineUsers = req.app.get("onlineUsers");
      const appStateMap = req.app.get("appState");
      const activeChats = req.app.get("activeChats");

      if (onlineUsers && onlineUsers[to]) {
        const deliveredAt = new Date();
        newMessage.status = "delivered";
        newMessage.deliveredAt = deliveredAt;
        await newMessage.save();
        io.to(onlineUsers[to]).emit("message", newMessage);
        io.to(onlineUsers[to]).emit("notification", {
          from,
          message: "Sent you a voice message",
          time: Date.now(),
        });
        console.log(`[Audio] Socket delivered to ${to}`);
      } else {
        console.log(`[Audio] ${to} has no active socket`);
      }

      const recipientIsViewingChat =
        appStateMap &&
        activeChats &&
        appStateMap[to] === "active" &&
        activeChats[to] === from;

      if (!recipientIsViewingChat) {
        try {
          const receiver = await findUserByPhoneNumber(
            User,
            to,
            "_id expoPushToken expoPushTokens notificationPrefs",
          );
          const prefs = receiver?.notificationPrefs || {};
          if (prefs.all === false || prefs.messages === false) {
            console.log(`[Audio] Push disabled by preferences for ${to}`);
          } else if (receiver?._id) {
            const senderName =
              senderUser.name || senderUser.username || from;
            const pushResult = await sendPushToUser(
              receiver._id,
              senderName,
              "Sent you a voice message",
              { type: "audio_message", from, to, senderId: String(senderUser._id) },
            );
            console.log(
              `[Audio] Push result for ${to}:`,
              pushResult ? pushResult.delivery : "no_push_token",
            );
          } else {
            console.log(`[Audio] No push token stored for ${to} — push skipped`);
          }
        } catch (pushError) {
          console.error(`[Audio] Push failed for ${to}:`, pushError.message || pushError);
        }
      } else {
        console.log(
          `[Audio] ${to} is actively viewing this chat — skipping push`,
        );
      }

      const serializedMessage = newMessage.toObject();
      const senderSocketId = onlineUsers?.[from];
      if (senderSocketId) {
        io?.to(senderSocketId).emit("messageSent", serializedMessage);
      }

      return res.json({
        success: true,
        message: serializedMessage,
      });
    } catch (err) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      console.error("send-audio error:", err);
      res.status(500).json({
        success: false,
        message: err.message || "Server error while uploading voice message",
      });
    }
  },
);

// GET /messages/:messageId/download â€” generate a proper Cloudinary download URL
router.get(
  "/messages/:messageId/preview",
  authMiddleware,
  rateLimit(60 * 1000, 60),
  async (req, res) => {
    try {
      const message = await Message.findById(req.params.messageId);
      if (!message) {
        return res.status(404).json({ success: false, message: "Message not found" });
      }

      const user = await User.findById(req.userId).select("PhoneNumber");
      if (!user) {
        return res.status(404).json({ success: false, message: "User not found" });
      }
      if (message.from !== user.PhoneNumber && message.to !== user.PhoneNumber) {
        return res.status(403).json({ success: false, message: "Unauthorized" });
      }

      const isVideo =
        message.cloudinaryResourceType === "video" ||
        message.fileType?.startsWith("video/");
      if (!isVideo) {
        return res.status(415).json({ success: false, message: "Message is not a video" });
      }

      let publicId = message.cloudinaryPublicId;
      let version;
      if (message.fileUrl) {
        const url = new URL(message.fileUrl);
        const segments = url.pathname.split("/").filter(Boolean);
        const uploadIndex = segments.indexOf("upload");
        if (uploadIndex > 0 && segments[uploadIndex - 1] === "video") {
          const assetSegments = segments.slice(uploadIndex + 1);
          if (assetSegments[0]?.includes(",")) assetSegments.shift();
          const versionMatch = assetSegments[0]?.match(/^v(\d+)$/);
          if (versionMatch) {
            version = versionMatch[1];
            assetSegments.shift();
          }
          if (!publicId && assetSegments.length) {
            const lastSegment = assetSegments.pop().replace(/\.[^/.]+$/, "");
            publicId = [...assetSegments, lastSegment].join("/");
          }
        }
      }

      if (!publicId) {
        return res.status(404).json({ success: false, message: "Video source not found" });
      }

      const previewUrl = cloudinary.url(publicId, {
        resource_type: "video",
        format: "mp4",
        transformation: [{ video_codec: "h264", audio_codec: "aac" }],
        secure: true,
        ...(version ? { version } : { force_version: false }),
      });

      return res.json({ success: true, previewUrl });
    } catch (err) {
      console.error("Video preview URL error:", err);
      return res.status(500).json({ success: false, message: "Could not prepare video preview" });
    }
  },
);

router.get(
  "/messages/:messageId/download",
  authMiddleware,
  rateLimit(60 * 1000, 60),
  async (req, res) => {
    try {
      const { messageId } = req.params;
      const userId = req.userId;

      if (!messageId)
        return res
          .status(400)
          .json({ success: false, message: "Message ID is required" });

      const message = await Message.findById(messageId);
      if (!message)
        return res
          .status(404)
          .json({ success: false, message: "Message not found" });

      const user = await User.findById(userId).select("PhoneNumber");
      if (!user)
        return res
          .status(404)
          .json({ success: false, message: "User not found" });

      if (
        message.from !== user.PhoneNumber &&
        message.to !== user.PhoneNumber
      ) {
        return res
          .status(403)
          .json({ success: false, message: "Unauthorized" });
      }

      if (!message.fileUrl)
        return res
          .status(404)
          .json({ success: false, message: "File not found" });

      // Get public ID from stored field or extract from URL
      let publicId = message.cloudinaryPublicId;
      let resourceType = message.cloudinaryResourceType || "auto";

      if (!publicId) {
        // Extract from URL: https://res.cloudinary.com/{cloud}/raw/upload/v{version}/{publicId}.{ext}
        const urlMatch = message.fileUrl.match(
          /\/(image|video|raw)\/upload\/(?:v\d+\/)?(.+?)(?:\.[^.]+)?$/,
        );
        if (urlMatch) {
          resourceType = urlMatch[1];
          publicId = urlMatch[2];
        }
      }

      if (!publicId) {
        return res
          .status(404)
          .json({ success: false, message: "File not found" });
      }

      // Use the admin-authenticated download API with type: "upload" â€” this
      // works for resource_type raw (PDF, ZIP, etc.) and bypasses the free-plan
      // PDF/archive delivery block, because delivery happens over an
      // authenticated API request rather than a public CDN URL.
      const fileName = message.fileName || message.fileUrl.split("/").pop();
      const downloadUrl = cloudinary.utils.private_download_url(
        publicId,
        fileName.split(".").pop() || "pdf",
        {
          resource_type: resourceType === "auto" ? "raw" : resourceType,
          type: "upload",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          attachment: true,
        },
      );

      res.json({
        success: true,
        downloadUrl,
        fileName: message.fileName || "download",
        fileType: message.fileType || "",
      });
    } catch (err) {
      console.error("Download file error:", err);
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// POST /users â€” find all users that match phone numbers from mobile
//  Fetch only registered contacts
router.post("/users", async (req, res) => {
  try {
    const { phoneNumbers, countryCode } = req.body;

    if (!phoneNumbers || !Array.isArray(phoneNumbers)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid contacts list" });
    }

    const phonePatterns = buildPhoneNumberMatchPatterns(phoneNumbers, countryCode);
    if (!phonePatterns.length) {
      return res.json({ success: true, users: [] });
    }
    console.log("Received contacts for lookup:", phoneNumbers.length);

    let requester = null;
    if (req.headers.authorization) {
      try {
        const t = req.headers.authorization.split(" ")[1];
        const dec = jwt.verify(t, process.env.JWT_SECRET);
        requester = await User.findById(dec.id).select("_id blockedUsers").lean();
      } catch {}
    }
    const blockedByMe = (requester?.blockedUsers || []).map((id) => String(id));
    const phoneOr = phonePatterns.map((pattern) => ({
      PhoneNumber: { $regex: pattern },
    }));
    const users = await User.find(
      { $or: phoneOr, ...(blockedByMe.length ? { _id: { $nin: blockedByMe } } : {}) },
      "name PhoneNumber online lastSeen profilePic blockedUsers",
    ).lean();
    const filtered = users
      .filter((u) => !requester || !(u.blockedUsers || []).some((id) => String(id) === String(requester._id)))
      .map(({ blockedUsers, ...rest }) => rest);
    console.log(" Found users:", filtered.length);
    res.json({ success: true, users: filtered });
  } catch (err) {
    console.error(" Error fetching contacts:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

/// route that get there recived name,picture by phone number
router.get("/user-info/:PhoneNumber", async (req, res) => {
  try {
    const { PhoneNumber } = req.params;

    if (!PhoneNumber) {
      return res.status(400).json({
        success: false,
        message: "Phone number is required",
      });
    }

    // Only select what you need â€” name, profilePic, PhoneNumber
    const user = await User.findOne({ PhoneNumber }).select(
      "name profilePic PhoneNumber online lastSeen",
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      user,
    });
  } catch (error) {
    console.error("Get user info error:", error);
    res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
});

//  Serve uploaded files publicly
router.use("/uploads", express.static(uploadDir));

router.get("/", (req, res) => {
  res.send(" LinkApp backend is live and ready!");
});

const getFcmTokenFromBody = (body = {}) => {
  const token = body.expoPushToken || body.fcmToken || body.token;
  return typeof token === "string" ? token.trim() : "";
};

const registerFcmToken = async (req, res) => {
  try {
    const token = getFcmTokenFromBody(req.body);
    if (!token || token.length > 4096) {
      return res.status(400).json({
        success: false,
        message: "A valid Expo push token is required",
      });
    }

    const result = await User.updateOne(
      { _id: req.userId },
      {
        $set: { expoPushToken: token },
        $addToSet: { expoPushTokens: token },
      },
    );
    if (result.matchedCount !== 1) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    res.json({ success: true, message: "Push token saved" });
  } catch (error) {
    console.error("Register push token error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// Canonical device-token registration. Account ownership comes from JWT.
router.post("/push-token", authMiddleware, pushTokenLimiter, registerFcmToken);

// Authenticated compatibility alias for clients migrating from /save-token.
router.post("/save-token", authMiddleware, pushTokenLimiter, registerFcmToken);

router.delete("/push-token", authMiddleware, pushTokenLimiter, async (req, res) => {
  try {
    const token = getFcmTokenFromBody(req.body);
    if (!token) {
      return res.status(400).json({ success: false, message: "Push token is required" });
    }

    await clearFcmToken(token, req.userId);
    // Also remove from the canonical expo token list if present.
    await User.updateOne({ _id: req.userId }, { $pull: { expoPushTokens: token } });
    await User.updateOne(
      { _id: req.userId, expoPushToken: token },
      { $set: { expoPushToken: "" } },
    );
    res.json({ success: true, message: "Push token removed" });
  } catch (error) {
    console.error("Remove FCM token error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// Send a test push only to the tokens owned by the authenticated user.
// Goes through the unified services/push.js (Expo) pipeline.
router.post("/send-notification", authMiddleware, pushTokenLimiter, async (req, res) => {
  try {
    const { title, body, data } = req.body || {};

    const user = await User.findById(req.userId)
      .select("expoPushToken expoPushTokens")
      .lean();
    const tokens = collectExpoPushTokens(user);
    if (tokens.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid Expo push token registered for this user",
      });
    }

    const result = await sendPushNotification(
      tokens,
      title || "New notification",
      body || "You have a new notification",
      data || {},
      { userId: req.userId },
    );

    if (!result.success) {
      return res.status(502).json({
        success: false,
        message: result.reason || "Push notification failed",
        result,
      });
    }

    res.json({ success: true, result });
  } catch (error) {
    console.error("Send notification error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

module.exports = router;



