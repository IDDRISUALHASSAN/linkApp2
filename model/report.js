const mongoose = require("mongoose");

const reportSchema = new mongoose.Schema(
  {
    reporter: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    targetType: {
      type: String,
      enum: ["video", "comment", "user", "inquiry_message", "group", "group_message"],
      required: true,
    },
    targetId: { type: String, required: true },
    reason: { type: String, required: true },
    details: { type: String, default: "" },
    snapshot: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ["open", "reviewing", "resolved", "dismissed"],
      default: "open",
    },
    handledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    assignedAt: { type: Date, default: null },
    escalated: { type: Boolean, default: false },
    escalatedAt: { type: Date, default: null },
    priority: {
      type: String,
      enum: ["low", "normal", "high"],
      default: "normal",
    },
    // Internal moderation notes — never exposed to end users.
    notes: [
      {
        _id: false,
        admin: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        text: { type: String, required: true, trim: true, maxlength: 2000 },
        at: { type: Date, default: Date.now },
      },
    ],
    resolution: { type: String, default: "" },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

reportSchema.index({ reporter: 1, targetType: 1, targetId: 1, status: 1 });

module.exports = mongoose.model("Report", reportSchema);