const mongoose = require("mongoose");

const groupInvitationSchema = new mongoose.Schema(
  {
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
      index: true,
    },
    tokenHash: { type: String, required: true, unique: true, select: false },
    tokenCiphertext: { type: String, default: "", select: false },
    tokenIv: { type: String, default: "", select: false },
    tokenTag: { type: String, default: "", select: false },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    expiresAt: { type: Date, default: null },
    maxUses: { type: Number, default: null, min: 1 },
    uses: { type: Number, default: 0, min: 0 },
    revokedAt: { type: Date, default: null },
    active: { type: Boolean, default: true, index: true },
  },
  { timestamps: true },
);

groupInvitationSchema.index({ group: 1, active: 1, createdAt: -1 });
groupInvitationSchema.index(
  { group: 1, active: 1 },
  {
    unique: true,
    name: "one_active_group_invitation",
    partialFilterExpression: { active: true },
  },
);
groupInvitationSchema.index(
  { expiresAt: 1 },
  {
    expireAfterSeconds: 0,
    partialFilterExpression: { expiresAt: { $type: "date" } },
  },
);

module.exports = mongoose.model("GroupInvitation", groupInvitationSchema);
