const express = require("express");
const mongoose = require("mongoose");
const authMiddleware = require("../middleware/auth");
const User = require("../model/user");
const Video = require("../model/video");
const Comment = require("../model/comment");
const Report = require("../model/report");

const router = express.Router();

const createRateLimiter = require("../middleware/rateLimit");
const reportLimiter = createRateLimiter(15 * 60 * 1000, 20); // 20 reports/15min

router.post("/reports", authMiddleware, reportLimiter, async (req, res) => {
  try {
    const { targetType, targetId, reason, details } = req.body;
    if (!["video", "comment", "user", "inquiry_message"].includes(targetType))
      return res.status(400).json({ success: false, message: "Invalid targetType" });
    if (!targetId || !reason)
      return res.status(400).json({ success: false, message: "targetId and reason required" });
    const existing = await Report.findOne({ reporter: req.userId, targetType, targetId, status: "open" });
    if (existing) return res.status(409).json({ success: false, message: "Already reported" });
    let snapshot = {};
    if (targetType === "video") {
      const v = await Video.findById(targetId).select("title description userId").lean();
      if (v) snapshot = { title: v.title, description: v.description, userId: v.userId };
    } else if (targetType === "comment") {
      const c = await Comment.findById(targetId).select("text userId").lean();
      if (c) snapshot = { text: c.text, userId: c.userId };
    } else if (targetType === "user") {
      const u = await User.findById(targetId).select("name username").lean();
      if (u) snapshot = { name: u.name, username: u.username };
    } else if (targetType === "inquiry_message") {
      // store copy of reported message text and ids
      snapshot = { messageId: targetId, text: details || "" };
    }
    const report = await Report.create({ reporter: req.userId, targetType, targetId, reason, details, snapshot });
    res.status(201).json({ success: true, data: report });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server error" });
  }
});

module.exports = router;