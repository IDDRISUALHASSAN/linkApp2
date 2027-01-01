const mongoose = require("mongoose");

const groupMessageSchema = new mongoose.Schema(
  {
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
      index: true,
    },
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    clientId: { type: String, required: true, trim: true, maxlength: 120 },
    text: { type: String, default: "", trim: true, maxlength: 10000 },
    type: {
      type: String,
      enum: ["text", "image", "video", "audio", "document", "system"],
      default: "text",
    },
    attachments: [
      {
        url: { type: String, default: "", maxlength: 2048 },
        publicId: { type: String, default: "", maxlength: 512 },
        resourceType: { type: String, default: "", maxlength: 40 },
        mimeType: { type: String, default: "", maxlength: 160 },
        name: { type: String, default: "", maxlength: 255 },
        size: { type: Number, default: 0, min: 0 },
      },
    ],
    replyTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "GroupMessage",
      default: null,
    },
    reactions: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        emoji: { type: String, required: true, maxlength: 16 },
      },
    ],
    readBy: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        readAt: { type: Date, default: Date.now },
      },
    ],
    deletedAt: { type: Date, default: null },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    systemEvent: {
      type: {
        type: String,
        enum: [
          "member_joined",
          "member_left",
          "member_removed",
          "admin_promoted",
          "admin_demoted",
          "group_name_changed",
          "group_picture_changed",
          "group_description_changed",
          "group_permissions_changed",
          "group_created",
        ],
      },
      actor: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      target: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      metadata: { type: mongoose.Schema.Types.Mixed },
    },
  },
  { timestamps: true },
);

groupMessageSchema.index(
  { group: 1, sender: 1, clientId: 1 },
  { unique: true, name: "group_message_sender_client_id_unique" },
);
groupMessageSchema.index({ group: 1, createdAt: -1 });

module.exports = mongoose.model("GroupMessage", groupMessageSchema);
