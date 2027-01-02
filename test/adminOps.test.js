const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

// Verify the models used by the admin platform load and enforce their rules.
const User = require("../model/user");
const Report = require("../model/report");
const Group = require("../model/group");
const AuditLog = require("../model/auditLog");
const PlatformSetting = require("../model/platformSetting");
const Announcement = require("../model/announcement");

test("User model supports platform admin roles", () => {
  const doc = new User({ PhoneNumber: "+233500000001", password: "x" });
  assert.equal(doc.role, "user");
  assert.equal(doc.adminRole, null);
  assert.deepEqual(doc.adminPermissions, []);
  assert.equal(doc.adminDeactivated, false);
});

test("User model rejects invalid platform roles", () => {
  const doc = new User({
    PhoneNumber: "+233500000002",
    password: "x",
    adminRole: "hacker",
  });
  expectValidation(doc, /hacker/);
});

// validateSync returns an error object rather than throwing for enum issues;
// helper keeps those assertions strict.
const expectValidation = (doc, re) => {
  const err = doc.validateSync();
  assert.ok(err, "expected validation error");
  assert.match(JSON.stringify(err.errors), re);
};

test("Report model accepts group and group_message targets", () => {
  const oid = new mongoose.Types.ObjectId();
  const groupReport = new Report({
    reporter: oid,
    targetType: "group",
    targetId: new mongoose.Types.ObjectId().toString(),
    reason: "spam",
  });
  assert.equal(groupReport.validateSync(), undefined); // no errors
  const gmReport = new Report({
    reporter: oid,
    targetType: "group_message",
    targetId: new mongoose.Types.ObjectId().toString(),
    reason: "abuse",
  });
  assert.equal(gmReport.validateSync(), undefined);
});

test("Report model stores assignment, notes and escalation", () => {
  const oid = new mongoose.Types.ObjectId();
  const r = new Report({
    reporter: oid,
    targetType: "user",
    targetId: oid.toString(),
    reason: "spam",
    assignedTo: oid,
    escalated: true,
    priority: "high",
  });
  r.notes.push({ admin: oid, text: "Investigated" });
  const err = r.validateSync();
  assert.equal(err, undefined);
  assert.equal(r.priority, "high");
  assert.equal(r.notes.length, 1);
});

test("Group model supports suspended status with reason", () => {
  const g = new Group({
    name: "Test",
    owner: new mongoose.Types.ObjectId(),
    createdBy: new mongoose.Types.ObjectId(),
    status: "suspended",
    statusReason: "violation",
  });
  const err = g.validateSync();
  assert.equal(err, undefined);
  assert.equal(g.status, "suspended");
});

test("Group model rejects invalid status", () => {
  const g = new Group({
    name: "Test2",
    owner: new mongoose.Types.ObjectId(),
    createdBy: new mongoose.Types.ObjectId(),
    status: "archived",
  });
  expectValidation(g, /archived/);
});

test("AuditLog is immutable via hooks", async () => {
  const oid = new mongoose.Types.ObjectId();
  await assert.rejects(
    () =>
      AuditLog.findOneAndUpdate(
        { _id: oid },
        { $set: { action: "tampered" } },
      ).exec(),
    /immutable/,
  );
});

test("PlatformSetting defaults are complete", async () => {
  const doc = new PlatformSetting({ key: "test-defaults" });
  const err = doc.validateSync();
  assert.equal(err, undefined);
  assert.equal(doc.account.registrationsEnabled, true);
  assert.equal(doc.messaging.maxAttachmentSizeMb, 25);
  assert.equal(doc.groups.creationEnabled, true);
  assert.equal(doc.application.maintenanceMode, false);
});

test("Announcement requires title and body", () => {
  const a = new Announcement({
    body: "hi",
    createdBy: new mongoose.Types.ObjectId(),
  });
  expectValidation(a, /title/i);
});
