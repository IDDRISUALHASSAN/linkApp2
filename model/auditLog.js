const mongoose = require("mongoose");

const auditLogSchema = new mongoose.Schema(
  {
    admin: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    action: { type: String, required: true },
    targetType: { type: String, required: true },
    targetId: { type: String, required: true },
    reason: { type: String, default: "" },
    ip: { type: String, default: "" },
    userAgent: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

// Immutable: no updates/deletes via API
auditLogSchema.pre("findOneAndUpdate", function () {
  throw new Error("AuditLog is immutable");
});
auditLogSchema.pre("updateOne", function () {
  throw new Error("AuditLog is immutable");
});
auditLogSchema.pre("deleteOne", function () {
  throw new Error("AuditLog is immutable");
});

module.exports = mongoose.model("AuditLog", auditLogSchema);