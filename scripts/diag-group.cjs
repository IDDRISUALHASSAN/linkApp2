require("dotenv").config();
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const User = require("../model/user");

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const stamp = String(Date.now()).slice(-6);
  const u = await User.create({
    PhoneNumber: "+23399" + stamp,
    name: "T",
    status: "active",
    tokenVersion: 0,
    isVerified: true,
    password: "diag",
  });
  const t = jwt.sign({ id: String(u._id), tokenVersion: 0 }, process.env.JWT_SECRET);
  const res = await fetch("http://localhost:3100/api/groups/create", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + t },
    body: JSON.stringify({ name: "diag" }),
  });
  console.log(res.status, (await res.text()).slice(0, 300));
  await User.deleteOne({ _id: u._id });
  await mongoose.disconnect();
})();
