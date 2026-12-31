// Diagnose why groups do not appear in the chat list for a user.
// Usage: node scripts/diag-chatlist.cjs <phoneNumber>
// Loads .env, finds the user, then:
//   1. GET /conversations/:phone  (what the chat list shows)
//   2. Looks up GroupMember docs for the user
//   3. GET /groups with a signed token (what /groups returns)
require("dotenv").config();
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");

const User = require("../model/user");
const GroupMember = require("../model/groupMember");
const Group = require("../model/group");
const GroupMessage = require("../model/groupMessage");

const BASE = process.env.DIAG_BASE || "http://localhost:3000";

(async () => {
  const phone = process.argv[2] || "+233500000000";
  try {
    await mongoose.connect(process.env.MONGO_URI);
  } catch (err) {
    console.error("DB connect failed:", err.message);
    process.exit(1);
  }

  let user = await User.findOne({ PhoneNumber: phone }).lean();
  if (!user) {
    const users = await User.find().select("PhoneNumber name").limit(5).lean();
    console.error("No user with phone", phone, "— sample phones:",
      users.map((u) => `${u.name}: ${u.PhoneNumber}`).join(" | "));
    await mongoose.disconnect();
    process.exit(1);
  }
  console.log("user:", user._id.toString(), user.name);

  const token = jwt.sign(
    { id: String(user._id), tokenVersion: user.tokenVersion || 0 },
    process.env.JWT_SECRET,
  );

  // 1. Conversations endpoint (skip HTTP checks if server is not running)
  let convRes = null;
  try {
    convRes = await fetch(
      `${BASE}/conversations/${encodeURIComponent(phone)}`,
    );
  } catch (err) {
    console.log("\n[HTTP] server not reachable at", BASE, "— skipping HTTP checks");
  }
  const convData = convRes
    ? (convRes.ok ? await convRes.json() : { success: false, status: convRes.status })
    : null;
  if (convData) {
    console.log(
      "\n[GET /conversations]",
      convRes.status,
      "count:",
      (convData.conversations || []).length,
      (convData.conversations || []).map((c) => c.name || c.phone).join(", ") || "(none)",
    );
  }

  // 2. Memberships straight from DB
  const memberships = await GroupMember.find({ user: user._id }).lean();
  console.log("\n[GroupMember docs]", memberships.length);
  for (const m of memberships) {
    const g = await Group.findById(m.group).lean();
    console.log(
      `  group=${m.group} status=${m.status} role=${m.role} groupName=${g ? g.name : "?"} groupStatus=${g ? g.status : "?"}`,
    );
  }

  // 3. /groups endpoint
  if (convRes) {
    const gRes = await fetch(`${BASE}/groups`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const gData = gRes.ok
      ? await gRes.json()
      : { success: false, status: gRes.status };
    console.log("\n[GET /groups]", gRes.status, gRes.ok ? "" : gData);
    if (gRes.ok) {
      for (const g of gData.groups || []) {
        console.log(
          `  group=${g._id} name=${g.name} memberCount=${g.memberCount} unread=${g.unreadCount}`,
        );
      }
    }
  }

  // 4. GroupMessage existence per group
  const activeGroups = memberships.filter((m) => m.status === "active");
  for (const m of activeGroups) {
    const count = await GroupMessage.countDocuments({ group: m.group });
    console.log(`\n[GroupMessage] group=${m.group} messages=${count}`);
  }

  await mongoose.disconnect();
})().catch((err) => {
  console.error("diag failed:", err);
  process.exit(1);
});
