const mongoose = require("mongoose");

// Singleton settings document. All keys validated on the backend;
// the frontend only renders what the API returns.
const platformSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: "global" },

    account: {
      registrationsEnabled: { type: Boolean, default: true },
      requireVerifiedAccounts: { type: Boolean, default: false },
      defaultPrivateAccounts: { type: Boolean, default: false },
    },

    messaging: {
      allowedAttachmentTypes: {
        type: [String],
        default: ["image", "video", "audio", "document"],
      },
      maxAttachmentSizeMb: { type: Number, default: 25, min: 1, max: 200 },
      spamProtectionEnabled: { type: Boolean, default: true },
      // messages per minute per user, 0 disables the limit
      messagesPerMinute: { type: Number, default: 0, min: 0, max: 600 },
      maxMessageLength: { type: Number, default: 10000, min: 1, max: 100000 },
    },

    groups: {
      creationEnabled: { type: Boolean, default: true },
      maxGroupsPerUser: { type: Number, default: 50, min: 1, max: 500 },
      maxMembersPerGroup: { type: Number, default: 1024, min: 2, max: 100000 },
      invitationsEnabled: { type: Boolean, default: true },
    },

    notifications: {
      maintenanceNotice: { type: String, default: "", maxlength: 500 },
      maintenanceNoticeEnabled: { type: Boolean, default: false },
    },

    application: {
      maintenanceMode: { type: Boolean, default: false },
      maintenanceMessage: {
        type: String,
        default:
          "LinkApp is under scheduled maintenance. Please try again later.",
        maxlength: 500,
      },
      features: {
        videos: { type: Boolean, default: true },
        groups: { type: Boolean, default: true },
        inquiries: { type: Boolean, default: true },
      },
    },

    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true },
);

platformSettingSchema.statics.get = async function () {
  let doc = await this.findOne({ key: "global" }).lean();
  if (!doc) {
    doc = await this.findOneAndUpdate(
      { key: "global" },
      {},
      { new: true, upsert: true, setDefaultsOnInsert: true },
    ).lean();
  }
  return doc;
};

module.exports = mongoose.model("PlatformSetting", platformSettingSchema);
