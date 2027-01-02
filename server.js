// server.js
const dns = require("dns");
dns.setServers(["8.8.8.8", "1.1.1.1"]);
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const bodyParser = require("body-parser");
const http = require("http");
const path = require("path");
const fs = require("fs");
require("dotenv").config();

const { Server } = require("socket.io");
const socketAuth = require("./middleware/socketAuth");
const { attachGroupSocketHandlers } = require("./services/groupSocketService");

const userRouter = require("./routes/userRouter");
const videoRouter = require("./routes/videoRouter");
const followRouter = require("./routes/followRouter");
const notificationRouter = require("./routes/notificationRouter");
const commentRouter = require("./routes/commentRouter");
const settingsRouter = require("./routes/settingsRouter");
const groupRouter = require("./routes/groupRouter");
const adminRouter = require("./routes/adminRouter");
const adminOpsRouter = require("./routes/adminOpsRouter");
const reportRouter = require("./routes/reportRouter");
const { router: inquiryRouter, startInquiryCleanup } = require("./routes/inquiryRouter");
const Message = require("./model/message");
const User = require("./model/user");
const { sendPushToUser } = require("./services/push");
const { normalizePhoneNumber } = require("./services/mnotifyOtp");
const { findUserByPhoneNumber } = require("./services/phoneNumberLookup");

const app = express();

// Middleware
app.use(cors({ origin: "*", methods: ["GET", "POST", "PUT", "DELETE"] }));
app.use(bodyParser.json());

// Root route for testing on Render
app.get("/", (req, res) => {
  res.send("LinkApp backend is live and running, MAllam!");
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "ok",
    database:
      mongoose.connection.readyState === 1 ? "connected" : "not-connected",
    port,
  });
});

// Ensure uploads folder exists and serve it
const uploadDir = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
app.use("/uploads", express.static(uploadDir));

// Mount your routes
app.use("/", userRouter);
app.use("/", videoRouter);
app.use("/", commentRouter);
app.use("/", followRouter);
app.use("/", notificationRouter);
app.use("/", settingsRouter);
app.use("/", groupRouter);
app.use("/", adminRouter);
app.use("/", adminOpsRouter);
app.use("/", reportRouter);
app.use("/", inquiryRouter);

// Create HTTP + WebSocket server
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
  transports: ["websocket", "polling"],
  pingInterval: 25000,
  pingTimeout: 60000,
});
io.use(socketAuth);
attachGroupSocketHandlers(io);

//attached globally
app.set("io", io);
global.__io = io;

// Online users map (phoneNumber -> primary socket.id), retained for route compatibility.
let onlineUsers = {};
const userSockets = new Map();
const socketUsers = new Map();
// App foreground state per phone number ("active" | "background")
let appState = {};
// Which conversation each phone number is actively viewing (phoneNumber -> chatPartner)
let activeChats = {};
app.set("onlineUsers", onlineUsers);
app.set("appState", appState);
app.set("activeChats", activeChats);

const setUserOnlineStatus = async (phoneNumber, status) => {
  try {
    return await User.findOneAndUpdate(
      { PhoneNumber: phoneNumber },
      {
        $set: {
          online: status,
          ...(status ? {} : { lastSeen: new Date() }),
        },
      },
      { new: true, select: "lastSeen" },
    );
  } catch (err) {
    console.error("Error updating user status:", err);
    return null;
  }
};

const emitToUser = (phoneNumber, event, payload) => {
  const sockets = userSockets.get(phoneNumber);
  if (sockets) {
    for (const socketId of sockets) {
      io.to(socketId).emit(event, payload);
    }
    return;
  }

  if (onlineUsers[phoneNumber]) {
    io.to(onlineUsers[phoneNumber]).emit(event, payload);
  }
};

io.on("connection", (socket) => {
  console.log("Socket connected:", socket.id);

  socket.on("login", async () => {
    const phoneNumber = socket.data.phoneNumber;

    const previousPhone = socketUsers.get(socket.id);
    if (previousPhone && previousPhone !== phoneNumber) {
      const previousSockets = userSockets.get(previousPhone);
      previousSockets?.delete(socket.id);
      if (previousSockets?.size) {
        onlineUsers[previousPhone] = previousSockets.values().next().value;
      } else {
        userSockets.delete(previousPhone);
        delete onlineUsers[previousPhone];
        delete appState[previousPhone];
        delete activeChats[previousPhone];
        const lastSeenUser = await setUserOnlineStatus(previousPhone, false);
        const previousPresence = {
          phoneNumber: previousPhone,
          online: false,
          lastSeen: lastSeenUser?.lastSeen || new Date(),
        };
        socket.broadcast.emit("userOffline", previousPhone);
        socket.broadcast.emit("presenceUpdate", previousPresence);
      }
    }

    const sockets = userSockets.get(phoneNumber) || new Set();
    const wasOffline = sockets.size === 0;
    sockets.add(socket.id);
    userSockets.set(phoneNumber, sockets);
    socketUsers.set(socket.id, phoneNumber);
    socket.join(`user:${phoneNumber}`);
    onlineUsers[phoneNumber] = socket.id;
    appState[phoneNumber] = "active";
    console.log(`${phoneNumber} logged in`);
    const user = await setUserOnlineStatus(phoneNumber, true);
    if (wasOffline) {
      socket.broadcast.emit("userOnline", phoneNumber);
      socket.broadcast.emit("presenceUpdate", {
        phoneNumber,
        online: true,
        lastSeen: user?.lastSeen || null,
      });
    }
  });

  socket.on("appState", ({ state } = {}) => {
    const phoneNumber = socket.data.phoneNumber;
    if (!["active", "background"].includes(state)) return;
    appState[phoneNumber] = state;
    console.log(`[AppState] ${phoneNumber}: ${state}`);
  });

  socket.on("viewChat", ({ chatWith } = {}) => {
    const phoneNumber = socket.data.phoneNumber;
    const chatPartner = normalizePhoneNumber(chatWith);
    if (!chatPartner) return;
    activeChats[phoneNumber] = chatPartner;
    console.log(`[ViewChat] ${phoneNumber} viewing chat with ${chatPartner}`);
  });

  socket.on("leaveChat", () => {
    const phoneNumber = socket.data.phoneNumber;
    delete activeChats[phoneNumber];
    console.log(`[LeaveChat] ${phoneNumber} left chat view`);
  });

  socket.on("message", async (payload = {}) => {
    const from = socket.data.phoneNumber;
    const { to: rawTo, text, clientId } = payload || {};
    const normalizedClientId =
      typeof clientId === "string" && clientId.trim() ? clientId.trim() : null;
    const emitMessageError = (message) =>
      socket.emit("messageError", { clientId: normalizedClientId, message });

    if (!rawTo || typeof text !== "string" || !text.trim()) {
      emitMessageError("Message text and recipient are required");
      return;
    }

    const to = normalizePhoneNumber(rawTo);
    if (!to) {
      emitMessageError("A valid recipient is required");
      return;
    }
    console.log("Incoming message:", { from, to, clientId: normalizedClientId });

    try {
      const [sender, receiver] = await Promise.all([
        findUserByPhoneNumber(User, from, "_id blockedUsers status suspendedUntil"),
        findUserByPhoneNumber(
          User,
          to,
          "_id blockedUsers messagePermission notificationPrefs",
        ),
      ]);
      if (!sender || !receiver) {
        emitMessageError("Recipient was not found");
        return;
      }
      // Enforcement: suspended/banned accounts can never send messages,
      // even with a socket that was opened before the action.
      const senderSuspended =
        sender.status === "suspended" &&
        sender.suspendedUntil &&
        new Date() < sender.suspendedUntil;
      if (sender.status === "banned" || senderSuspended) {
        emitMessageError("Your account is restricted. Contact support.");
        socket.disconnect(true);
        return;
      }
      const blocked =
        (sender.blockedUsers || []).some((id) => String(id) === String(receiver._id)) ||
        (receiver.blockedUsers || []).some((id) => String(id) === String(sender._id));
      if (blocked) {
        emitMessageError("Messages are not allowed between these accounts");
        return;
      }
      const perm = receiver.messagePermission || "everyone";
      if (perm === "none") {
        emitMessageError("This user does not accept messages");
        return;
      }
      if (perm === "followers") {
        // Existing conversations always allow replies — the permission only
        // gates starting a NEW chat.
        const hasHistory = await Message.exists({
          $or: [
            { from, to },
            { from: to, to: from },
          ],
        });
        if (!hasHistory) {
          const Follow = require("./model/follow");
          const follows = await Follow.findOne({ follower: sender._id, following: receiver._id }).lean();
          if (!follows) {
            emitMessageError("Follow this user before sending a message");
            return;
          }
        }
      }
    } catch (error) {
      console.error("Message permission check error:", error.message);
      emitMessageError("Could not verify message permissions");
      return;
    }

    const trimmedText = text.trim();
    try {
      if (normalizedClientId) {
        const existing = await Message.findOne({
          from,
          clientId: normalizedClientId,
        });
        if (existing) {
          socket.emit("messageSent", existing);
          return;
        }
      }

      const msg = new Message({
        from,
        to,
        text: trimmedText,
        clientId: normalizedClientId || undefined,
        createdAt: new Date(),
        read: false,
        status: "sent",
      });
      await msg.save();
      console.log(`[Message] Saved message from ${from} to ${to}`);

      const recipientConnected = Boolean(userSockets.get(to)?.size || onlineUsers[to]);
      if (recipientConnected) {
        const deliveredAt = new Date();
        const deliveredPayload = {
          ...msg.toObject(),
          status: "delivered",
          deliveredAt: deliveredAt.toISOString(),
        };
        emitToUser(to, "message", deliveredPayload);
        emitToUser(to, "notification", {
          from,
          message: trimmedText,
          time: Date.now(),
        });
        await Message.updateOne(
          { _id: msg._id },
          { $set: { deliveredAt, status: "delivered" } },
        );
        socket.emit("messageDelivered", {
          messageId: msg._id.toString(),
          clientId: normalizedClientId,
          status: "delivered",
          deliveredAt: deliveredAt.toISOString(),
        });
        console.log(`[Message] Socket delivered to ${to}`);
      } else {
        console.log(`[Message] ${to} has no active socket`);
      }

      const recipientIsViewingChat =
        appState[to] === "active" && activeChats[to] === from;
      if (recipientIsViewingChat) {
        console.log(`[Message] ${to} is actively viewing this chat - skipping push`);
      } else {
        try {
          const receiver = await findUserByPhoneNumber(
            User,
            to,
            "_id expoPushToken expoPushTokens notificationPrefs",
          );
          const prefs = receiver?.notificationPrefs || {};
          if (prefs.all === false || prefs.messages === false) {
            console.log(`[Message] Push disabled by preferences for ${to}`);
          } else if (receiver?._id) {
            const senderUser = await User.findById(sender._id).select("name username");
            const senderName = senderUser?.name || senderUser?.username || from;
            const pushResult = await sendPushToUser(
              receiver._id,
              senderName,
              trimmedText || "Sent you a message",
              { type: "chat_message", from, to, senderId: String(sender._id) },
            );
            console.log(
              `[Message] Push result for ${to}:`,
              pushResult ? pushResult.delivery : "no_push_token",
            );
          }
        } catch (pushError) {
          console.error(`[Message] Push failed for ${to}:`, pushError.message || pushError);
        }
      }

      const savedMessage = await Message.findById(msg._id).lean();
      socket.emit("messageSent", savedMessage || msg.toObject());
    } catch (error) {
      if (error?.code === 11000 && normalizedClientId) {
        const existing = await Message.findOne({
          from,
          clientId: normalizedClientId,
        }).lean();
        if (existing) {
          socket.emit("messageSent", existing);
          return;
        }
      }
      console.error("Message save/delivery error:", error);
      emitMessageError("Message could not be sent. Please try again.");
    }
  });

  socket.on("likeMessage", async ({ messageId }) => {
    const phoneNumber = socketUsers.get(socket.id);
    if (!messageId || !phoneNumber) return;
    try {
      const user = await User.findOne({ PhoneNumber: phoneNumber }).select("_id");
      if (!user) return;

      const msg = await Message.findById(messageId);
      if (!msg) return;
      if (msg.from !== phoneNumber && msg.to !== phoneNumber) return;

      const userId = user._id.toString();
      const userIdStr = userId;
      const alreadyLiked = msg.likes.some((l) => l.toString() === userIdStr);

      if (alreadyLiked) {
        msg.likes = msg.likes.filter((l) => l.toString() !== userIdStr);
        msg.likesCount = Math.max(0, msg.likesCount - 1);
      } else {
        msg.likes.push(userId);
        msg.likesCount += 1;
      }
      await msg.save();

      const payload = {
        messageId: msg._id.toString(),
        userId,
        liked: !alreadyLiked,
        likesCount: msg.likesCount,
      };
      emitToUser(msg.from, "messageLikeUpdate", payload);
      emitToUser(msg.to, "messageLikeUpdate", payload);
    } catch (err) {
      console.error("Like message error:", err);
    }
  });

  socket.on("messageReaction", async ({ messageId, emoji }) => {
    const phoneNumber = socketUsers.get(socket.id);
    const allowedReactions = ["❤️", "😂", "😮", "😢", "🙏"];
    if (!phoneNumber || !mongoose.Types.ObjectId.isValid(messageId)) return;
    if (emoji !== null && !allowedReactions.includes(emoji)) return;

    try {
      const [user, message] = await Promise.all([
        User.findOne({ PhoneNumber: phoneNumber }).select("_id"),
        Message.findById(messageId),
      ]);
      if (!user || !message) return;
      if (message.from !== phoneNumber && message.to !== phoneNumber) return;

      const userId = String(user._id);
      const previousReaction = message.reactions.find(
        (reaction) => String(reaction.user) === userId,
      );
      const shouldRemove = !emoji || previousReaction?.emoji === emoji;
      message.reactions = message.reactions.filter(
        (reaction) => String(reaction.user) !== userId,
      );
      if (!shouldRemove) message.reactions.push({ user: user._id, emoji });
      await message.save();

      const payload = {
        messageId: String(message._id),
        reactions: message.reactions.map((reaction) => ({
          userId: String(reaction.user),
          emoji: reaction.emoji,
        })),
      };
      emitToUser(message.from, "messageReactionUpdate", payload);
      emitToUser(message.to, "messageReactionUpdate", payload);
    } catch (err) {
      console.error("Message reaction error:", err);
    }
  });

  socket.on("loadHistory", async ({ to } = {}) => {
    const from = socket.data.phoneNumber;
    to = normalizePhoneNumber(to);
    if (!to) return;
    try {
      const history = await Message.find({
        $or: [
          { from, to },
          { from: to, to: from },
        ],
      }).sort({ createdAt: 1 });
      socket.emit("history", history);
    } catch (err) {
      console.error("Error loading history:", err);
      socket.emit("history", []);
    }
  });

  socket.on("typing", ({ to, isTyping } = {}) => {
    const from = socket.data.phoneNumber;
    to = normalizePhoneNumber(to);
    if (!to) return;
    if (onlineUsers[to]) {
      emitToUser(to, "typing", { from, isTyping: Boolean(isTyping) });
    }
  });

  socket.on("stopTyping", ({ to } = {}) => {
    const from = socket.data.phoneNumber;
    to = normalizePhoneNumber(to);
    if (!to) return;
    if (onlineUsers[to]) {
      emitToUser(to, "stopTyping", { from });
      emitToUser(to, "typing", { from, isTyping: false });
    }
  });

  socket.on("join", () => {
    socket.join(`user:${socket.data.phoneNumber}`);
    socket.join(`user:${socket.data.userId}`);
  });

  socket.on("joinInquiry", () => {
    socket.join(`inquiry:${socket.data.userId}`);
    socket.join(`inquiry:${socket.data.phoneNumber}`);
  });

  socket.on("disconnect", async () => {
    console.log("Socket disconnected:", socket.id);
    const phone = socketUsers.get(socket.id);
    socketUsers.delete(socket.id);
    if (phone) {
      const sockets = userSockets.get(phone);
      sockets?.delete(socket.id);

      if (!sockets?.size) {
        userSockets.delete(phone);
        delete onlineUsers[phone];
        delete appState[phone];
        delete activeChats[phone];
        const user = await setUserOnlineStatus(phone, false);
        const presence = {
          phoneNumber: phone,
          online: false,
          lastSeen: user?.lastSeen || new Date(),
        };
        socket.broadcast.emit("userOffline", phone);
        socket.broadcast.emit("presenceUpdate", presence);
      } else if (onlineUsers[phone] === socket.id) {
        onlineUsers[phone] = sockets.values().next().value;
      }
    }
  });
});

const port = Number(process.env.PORT) || 3000;

const startServer = () => {
  server.listen(port, "0.0.0.0", () => {
    console.log("Server running on port", port);
  });
};

const startDatabase = async () => {
  if (!process.env.MONGO_URI) {
    console.warn(
      "MONGO_URI is not set. Create a .env file with your MongoDB Atlas connection string.",
    );
    startServer();
    return;
  }

  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("Connected to MongoDB");
    startInquiryCleanup();
    startServer();
  } catch (err) {
    console.error("DB error:", err.message || err);
    console.warn(
      "The server is still running, but database-backed routes will fail until MongoDB is reachable.",
    );
    startServer();
  }
};

startDatabase();
