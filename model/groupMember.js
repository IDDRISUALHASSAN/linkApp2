const mongoose = require("mongoose");

const groupMemberSchema = new mongoose.Schema(
  {
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    role: {
      type: String,
      enum: ["owner", "admin", "member"],
      default: "member",
    },
    status: {
      type: String,
      enum: ["active", "left", "removed", "banned"],
      default: "active",
    },
    joinedAt: { type: Date, default: Date.now },
    leftAt: { type: Date, default: null },
    lastReadMessage: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "GroupMessage",
      default: null,
    },
    mutedUntil: { type: Date, default: null },
    archived: { type: Boolean, default: false },
    notificationEnabled: { type: Boolean, default: true },
  },
  { timestamps: true },
);

groupMemberSchema.index({ group: 1, user: 1 }, { unique: true });
groupMemberSchema.index({ user: 1, status: 1, group: 1 });
groupMemberSchema.index({ group: 1, status: 1, role: 1 });

module.exports = mongoose.model("GroupMember", groupMemberSchema);
