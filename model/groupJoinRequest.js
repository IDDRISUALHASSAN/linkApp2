const mongoose = require("mongoose");

const groupJoinRequestSchema = new mongoose.Schema(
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
    invitation: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "GroupInvitation",
      default: null,
    },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "cancelled"],
      default: "pending",
      index: true,
    },
    requestedAt: { type: Date, default: Date.now },
    resolvedAt: { type: Date, default: null },
    resolvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true },
);

groupJoinRequestSchema.index(
  { group: 1, user: 1, status: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "pending" },
  },
);
groupJoinRequestSchema.index({ group: 1, status: 1, requestedAt: -1 });

module.exports = mongoose.model("GroupJoinRequest", groupJoinRequestSchema);
