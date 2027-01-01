const fs = require("fs");
const path = require("path");
const cloudinary = require("../cloudinary");
const GroupMessage = require("../model/groupMessage");
const {
  GroupServiceError,
  requireGroupContext,
  requireRole,
} = require("../services/groupService");
const { createGroupSystemMessage } = require("../services/groupSocketService");

const IMAGE_SIZE_LIMIT = 10 * 1024 * 1024;
const VIDEO_SIZE_LIMIT = 50 * 1024 * 1024;
const AUDIO_SIZE_LIMIT = 20 * 1024 * 1024;
const DOCUMENT_SIZE_LIMIT = 20 * 1024 * 1024;
const MAX_TOTAL_SIZE = Math.max(
  IMAGE_SIZE_LIMIT,
  VIDEO_SIZE_LIMIT,
  AUDIO_SIZE_LIMIT,
  DOCUMENT_SIZE_LIMIT,
);

const IMAGE_MIME = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
];
const VIDEO_MIME = [
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-matroska",
  "video/mpeg",
  "video/3gpp",
  "video/3gpp2",
  "video/x-msvideo",
];
const AUDIO_MIME = [
  "audio/mpeg",
  "audio/mp4",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/aac",
  "audio/mp3",
];
const DOCUMENT_MIME = [
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
  "application/x-rar-compressed",
  "application/x-7z-compressed",
  "application/octet-stream",
];

const ALL_MIME = [...IMAGE_MIME, ...VIDEO_MIME, ...AUDIO_MIME, ...DOCUMENT_MIME];
const LIMIT_FOR_KIND = {
  image: IMAGE_SIZE_LIMIT,
  video: VIDEO_SIZE_LIMIT,
  audio: AUDIO_SIZE_LIMIT,
  document: DOCUMENT_SIZE_LIMIT,
};

const getGroupUpload = () => {
  const multer = require("multer");
  const storage = multer.diskStorage({
    destination: (req, file, cb) => {
      const uploadPath = path.join(__dirname, "../uploads/group");
      fs.mkdirSync(uploadPath, { recursive: true });
      cb(null, uploadPath);
    },
    filename: (req, file, cb) => {
      const uniqueName = `group-${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`;
      cb(null, uniqueName);
    },
  });
  return multer({
    storage,
    limits: { fileSize: MAX_TOTAL_SIZE, files: 1 },
    fileFilter: (req, file, cb) => {
      if (ALL_MIME.includes(file.mimetype)) cb(null, true);
      else {
        const error = new Error("This file type is not allowed");
        error.code = "GROUP_FILE_TYPE_UNSUPPORTED";
        cb(error);
      }
    },
  });
};

const sendGroupMediaError = (res, error) => {
  if (error instanceof GroupServiceError) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }
  if (error?.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ success: false, message: "File is too large" });
  }
  if (error?.code === "GROUP_FILE_TYPE_UNSUPPORTED") {
    return res.status(415).json({ success: false, message: "This file type is not allowed" });
  }
  console.error("Group media error:", error);
  return res.status(500).json({ success: false, message: "Upload failed" });
};

const createGroupUploadMiddleware = (fieldName = "file") => {
  const upload = getGroupUpload().single(fieldName);
  return (req, res, next) => {
    upload(req, res, (error) => {
      if (error) return sendGroupMediaError(res, error);
      next();
    });
  };
};

const requireSendPermission = (group, membership) => {
  if (
    group.settings?.sendMessages === "admins" &&
    membership.role === "member"
  ) {
    throw new GroupServiceError(
      403,
      "Only administrators can send messages in this group",
      "SEND_FORBIDDEN",
    );
  }
};

const authorizeGroupAttachmentUpload = async (req, res, next) => {
  try {
    const context = await requireGroupContext(req.params.groupId, req.userId);
    requireSendPermission(context.group, context.membership);
    req.groupMediaContext = context;
    next();
  } catch (error) {
    sendGroupMediaError(res, error);
  }
};

const authorizeGroupPictureUpload = async (req, res, next) => {
  try {
    const context = await requireGroupContext(req.params.groupId, req.userId);
    if ((context.group.settings?.editInfo || "admins") === "admins") {
      requireRole(context.membership, "admin");
    }
    req.groupPictureContext = context;
    next();
  } catch (error) {
    sendGroupMediaError(res, error);
  }
};

const detectKind = (mimeType) => {
  if (IMAGE_MIME.includes(mimeType)) return "image";
  if (VIDEO_MIME.includes(mimeType)) return "video";
  if (AUDIO_MIME.includes(mimeType)) return "audio";
  return "document";
};

const uploadGroupAttachment = async (req, res) => {
  let uploadedPublicId = null;
  let uploadedResourceType = null;
  try {
    const groupId = req.params.groupId;
    const context = req.groupMediaContext || await requireGroupContext(groupId, req.userId);
    requireSendPermission(context.group, context.membership);
    if (!req.file) return res.status(400).json({ success: false, message: "A file is required" });

    const kind = detectKind(req.file.mimetype);
    if (req.file.size > LIMIT_FOR_KIND[kind]) {
      return res.status(413).json({
        success: false,
        message: `This ${kind} is too large. Maximum ${Math.round(LIMIT_FOR_KIND[kind] / (1024 * 1024))}MB.`,
      });
    }

    uploadedResourceType = kind === "image" ? "image" : kind === "video" ? "video" : "raw";
    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: `linkapp/groups/${String(context.group._id)}`,
      resource_type: uploadedResourceType,
      type: "upload",
    });
    uploadedPublicId = result.public_id;

    const attachment = {
      url: cloudinary.url(result.public_id, {
        secure: true,
        resource_type: uploadedResourceType,
        type: "upload",
      }),
      publicId: result.public_id,
      resourceType: uploadedResourceType,
      mimeType: req.file.mimetype,
      name: (req.file.originalname || "file").slice(0, 255),
      size: req.file.size || 0,
    };
    return res.status(201).json({ success: true, attachment, kind });
  } catch (error) {
    if (uploadedPublicId) {
      try {
        await cloudinary.uploader.destroy(uploadedPublicId, { resource_type: uploadedResourceType });
      } catch (cleanupError) {
        console.error("Group attachment cleanup failed:", cleanupError.message);
      }
    }
    return sendGroupMediaError(res, error);
  } finally {
    if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
  }
};

const uploadGroupPicture = async (req, res) => {
  let uploadedPublicId = null;
  try {
    const groupId = req.params.groupId;
    const { group, membership } = req.groupPictureContext || await requireGroupContext(groupId, req.userId);
    if ((group.settings?.editInfo || "admins") === "admins") requireRole(membership, "admin");
    if (!req.file) return res.status(400).json({ success: false, message: "An image file is required" });
    if (!IMAGE_MIME.includes(req.file.mimetype)) return res.status(415).json({ success: false, message: "Only image files are allowed" });
    if (req.file.size > IMAGE_SIZE_LIMIT) return res.status(413).json({ success: false, message: "Group picture is too large" });

    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: `linkapp/groups/${String(group._id)}/picture`,
      resource_type: "image",
      type: "upload",
    });
    uploadedPublicId = result.public_id;
    const previousId = group.picture?.publicId;
    group.picture = { url: result.secure_url, publicId: result.public_id, resourceType: "image" };
    await group.save();
    if (previousId && previousId !== uploadedPublicId) {
      cloudinary.uploader.destroy(previousId, { resource_type: "image" }).catch(() => {});
    }
    const io = req.app.get("io");
    if (io) {
      try {
        await createGroupSystemMessage({
          io,
          groupId: group._id,
          actorId: req.userId,
          eventType: "group_picture_changed",
          text: "The group picture was changed",
        });
      } catch (eventError) {
        console.error("Group picture system event failed:", eventError.message || eventError);
      }
    }
    return res.json({ success: true, picture: group.picture });
  } catch (error) {
    if (uploadedPublicId) cloudinary.uploader.destroy(uploadedPublicId, { resource_type: "image" }).catch(() => {});
    return sendGroupMediaError(res, error);
  } finally {
    if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
  }
};

const getGroupAttachment = async (req) => {
  const { group } = await requireGroupContext(req.params.groupId, req.userId);
  const message = await GroupMessage.findOne({ _id: req.params.messageId, group: group._id }).lean();
  if (!message) throw new GroupServiceError(404, "Message not found", "MESSAGE_NOT_FOUND");
  const index = Number(req.params.attachmentIndex || 0);
  const attachment = message.attachments?.[index];
  if (!attachment?.publicId || !["image", "video", "raw"].includes(attachment.resourceType)) {
    throw new GroupServiceError(404, "Attachment not found", "ATTACHMENT_NOT_FOUND");
  }
  const expectedPrefix = `linkapp/groups/${String(group._id)}/`;
  if (!String(attachment.publicId).startsWith(expectedPrefix)) {
    throw new GroupServiceError(403, "Attachment is not owned by this group", "ATTACHMENT_FORBIDDEN");
  }
  return { message, attachment };
};

const getGroupAttachmentDownload = async (req, res) => {
  try {
    const { attachment } = await getGroupAttachment(req);
    const fileName = attachment.name || "download";
    const extension = path.extname(fileName).replace(/^\./, "") || (attachment.resourceType === "video" ? "mp4" : "bin");
    const downloadUrl = cloudinary.utils.private_download_url(attachment.publicId, extension, {
      resource_type: attachment.resourceType,
      type: "upload",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      attachment: true,
    });
    return res.json({ success: true, downloadUrl, fileName, fileType: attachment.mimeType || "" });
  } catch (error) {
    return sendGroupMediaError(res, error);
  }
};

const getGroupAttachmentPreview = async (req, res) => {
  try {
    const { attachment } = await getGroupAttachment(req);
    if (attachment.resourceType === "video") {
      const previewUrl = cloudinary.url(attachment.publicId, {
        resource_type: "video",
        type: "upload",
        secure: true,
        sign_url: true,
        format: "mp4",
        transformation: [{ video_codec: "h264", audio_codec: "aac" }],
      });
      return res.json({ success: true, previewUrl });
    }
    if (attachment.resourceType === "image") {
      const previewUrl = cloudinary.url(attachment.publicId, {
        resource_type: "image",
        type: "upload",
        secure: true,
        sign_url: true,
      });
      return res.json({ success: true, previewUrl });
    }
    return res.status(415).json({ success: false, message: "Attachment has no inline preview" });
  } catch (error) {
    return sendGroupMediaError(res, error);
  }
};

module.exports = {
  getGroupUpload,
  createGroupUploadMiddleware,
  authorizeGroupAttachmentUpload,
  authorizeGroupPictureUpload,
  uploadGroupAttachment,
  uploadGroupPicture,
  getGroupAttachmentDownload,
  getGroupAttachmentPreview,
  IMAGE_MIME,
  VIDEO_MIME,
  AUDIO_MIME,
  DOCUMENT_MIME,
};
