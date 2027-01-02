const mongoose = require("mongoose");

const groupSettingsSchema = new mongoose.Schema(
  {
    editInfo: {
      type: String,
      enum: ["everyone", "admins"],
      default: "admins",
    },
    sendMessages: {
      type: String,
      enum: ["everyone", "admins"],
      default: "everyone",
    },
    addMembers: {
      type: String,
      enum: ["everyone", "admins"],
      default: "everyone",
    },
    approveNewMembers: { type: Boolean, default: false },
    invitationsEnabled: { type: Boolean, default: true },
    readReceipts: { type: Boolean, default: true },
    forwardingPolicy: {
      type: String,
      enum: ["allowed", "warn", "disabled"],
      default: "allowed",
    },
    disappearingSeconds: { type: Number, default: null, min: 0 },
  },
  { _id: false },
);

const groupSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    description: { type: String, default: "", trim: true, maxlength: 1000 },
    picture: {
      url: { type: String, default: "", trim: true, maxlength: 2048 },
      publicId: { type: String, default: "", trim: true, maxlength: 512 },
      resourceType: { type: String, default: "image", trim: true, maxlength: 40 },
    },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    status: {
      type: String,
      enum: ["active", "closed", "deleted", "suspended"],
      default: "active",
      index: true,
    },
    statusReason: { type: String, default: "", maxlength: 500 },
    suspendedUntil: { type: Date, default: null },
    settings: { type: groupSettingsSchema, default: () => ({}) },
    memberCount: { type: Number, default: 1, min: 0 },
    lastMessage: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "GroupMessage",
      default: null,
    },
    lastActivityAt: { type: Date, default: Date.now, index: true },
    closedAt: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

groupSchema.index({ owner: 1, status: 1 });
groupSchema.index({ status: 1, lastActivityAt: -1 });

module.exports = mongoose.model("Group", groupSchema);
