const fs = require("fs");
const path = require("path");
const cloudinary = require("../cloudinary");
const {
  GroupServiceError,
  requireGroupContext,
  requireRole,
} = require("../services/groupService");

const IMAGE_SIZE_LIMIT = 10 * 1024 * 1024;
const VIDEO_SIZE_LIMIT = 50 * 1024 * 1024;
const DOCUMENT_SIZE_LIMIT = 20 * 1024 * 1024;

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
];
const DOCUMENT_MIME = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain",
  "text/csv",
  "application/zip",
];

const MAX_TOTAL_SIZE = IMAGE_SIZE_LIMIT;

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
  const allowed = [...IMAGE_MIME, ...VIDEO_MIME, ...DOCUMENT_MIME];
  return multer({
    storage,
    limits: { fileSize: MAX_TOTAL_SIZE, files: 1 },
    fileFilter: (req, file, cb) => {
      if (allowed.includes(file.mimetype)) cb(null, true);
      else cb(new Error("This file type is not allowed"));
    },
  });
};

const detectKind = (mimeType) => {
  if (IMAGE_MIME.includes(mimeType)) return "image";
  if (VIDEO_MIME.includes(mimeType)) return "video";
  return "document";
};

const LIMIT_FOR_KIND = {
  image: IMAGE_SIZE_LIMIT,
  video: VIDEO_SIZE_LIMIT,
  document: DOCUMENT_SIZE_LIMIT,
};

const uploadGroupAttachment = async (req, res) => {
  let uploadedPublicId = null;
  let uploadedResourceType = null;
  try {
    const groupId = req.params.groupId;
    const { group, membership } = await requireGroupContext(
      groupId,
      req.userId,
    );
    requireSendPermission(group, membership);

    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "A file is required" });
    }
    const kind = detectKind(req.file.mimetype);
    if (req.file.size > LIMIT_FOR_KIND[kind]) {
      return res.status(400).json({
        success: false,
        message: `This ${kind} is too large. Maximum ${Math.round(LIMIT_FOR_KIND[kind] / (1024 * 1024))}MB.`,
      });
    }

    uploadedResourceType =
      kind === "image" ? "image" : kind === "video" ? "video" : "raw";
    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: `linkapp/groups/${String(group._id)}`,
      resource_type: uploadedResourceType,
    });
    uploadedPublicId = result.public_id;

    const attachment = {
      url: result.secure_url,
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
        await cloudinary.uploader.destroy(uploadedPublicId, {
          resource_type: uploadedResourceType,
        });
      } catch (cleanupError) {
        console.error("Group attachment cleanup failed:", cleanupError.message);
      }
    }
    if (error instanceof GroupServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }
    if (error?.code === "LIMIT_FILE_SIZE") {
      return res
        .status(400)
        .json({ success: false, message: "File is too large" });
    }
    console.error("Group attachment upload error:", error);
    return res.status(500).json({ success: false, message: "Upload failed" });
  } finally {
    if (req.file?.path) {
      fs.promises.unlink(req.file.path).catch(() => {});
    }
  }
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

const uploadGroupPicture = async (req, res) => {
  let uploadedPublicId = null;
  try {
    const groupId = req.params.groupId;
    const { group, membership } = await requireGroupContext(
      groupId,
      req.userId,
    );
    if (group.settings.editInfo === "admins") requireRole(membership, "admin");

    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "An image file is required" });
    }
    if (!IMAGE_MIME.includes(req.file.mimetype)) {
      return res
        .status(400)
        .json({ success: false, message: "Only image files are allowed" });
    }

    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: `linkapp/groups/${String(group._id)}/picture`,
      resource_type: "image",
    });
    uploadedPublicId = result.public_id;

    // Remove the previous group picture if it was uploaded to Cloudinary.
    const previousId = group.picture?.publicId;
    if (previousId && previousId !== uploadedPublicId) {
      cloudinary.uploader
        .destroy(previousId, { resource_type: "image" })
        .catch(() => {});
    }

    group.picture = {
      url: result.secure_url,
      publicId: result.public_id,
      resourceType: "image",
    };
    await group.save();
    return res.json({
      success: true,
      picture: group.picture,
    });
  } catch (error) {
    if (uploadedPublicId) {
      try {
        await cloudinary.uploader.destroy(uploadedPublicId, {
          resource_type: "image",
        });
      } catch (cleanupError) {
        console.error("Group picture cleanup failed:", cleanupError.message);
      }
    }
    if (error instanceof GroupServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }
    console.error("Group picture upload error:", error);
    return res.status(500).json({ success: false, message: "Upload failed" });
  } finally {
    if (req.file?.path) {
      fs.promises.unlink(req.file.path).catch(() => {});
    }
  }
};

module.exports = {
  getGroupUpload,
  uploadGroupAttachment,
  uploadGroupPicture,
  IMAGE_MIME,
  VIDEO_MIME,
  DOCUMENT_MIME,
};
