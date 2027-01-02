const mongoose = require("mongoose");

// Persisted platform-wide announcements (distinct from one-shot push broadcasts).
const announcementSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    body: { type: String, required: true, trim: true, maxlength: 2000 },
    audience: {
      type: String,
      enum: ["all", "active", "suspended", "admins"],
      default: "all",
    },
    sendPush: { type: Boolean, default: false },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    deliveredCount: { type: Number, default: 0, min: 0 },
    deliveredAt: { type: Date, default: null },
  },
  { timestamps: true },
);

announcementSchema.index({ createdAt: -1 });

module.exports = mongoose.model("Announcement", announcementSchema);
