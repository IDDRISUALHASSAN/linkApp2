// Check the deployed server: sign a token for a user in this DB and call /groups.
// Usage: node scripts/diag-live-groups.cjs <phoneNumber>
require("dotenv").config();
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const User = require("../model/user");

const BASE = process.env.DIAG_LIVE_BASE || "https://linkapp2.onrender.com";

(async () => {
  const phone = process.argv[2] || "+233549921533";
  await mongoose.connect(process.env.MONGO_URI);
  const user = await User.findOne({ PhoneNumber: phone }).lean();
  if (!user) {
    console.error("no user", phone);
    process.exit(1);
  }
  const token = jwt.sign(
    { id: String(user._id), tokenVersion: user.tokenVersion || 0 },
    process.env.JWT_SECRET,
  );
  const res = await fetch(`${BASE}/groups`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = res.ok ? await res.json() : await res.text();
  console.log("status:", res.status);
  console.log(JSON.stringify(data, null, 2).slice(0, 3000));
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
