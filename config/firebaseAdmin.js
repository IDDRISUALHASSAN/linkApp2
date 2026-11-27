require("dotenv").config();

const { getApps, getApp, initializeApp, cert, applicationDefault } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");

const getPrivateKey = () => {
  const value = process.env.FIREBASE_PRIVATE_KEY;
  return value ? value.replace(/\\n/g, "\n") : "";
};

const hasExplicitCredentials = () =>
  Boolean(
    process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      getPrivateKey(),
  );

const hasApplicationDefaultCredentials = () =>
  Boolean(
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
      process.env.GOOGLE_CLOUD_PROJECT ||
      process.env.GCLOUD_PROJECT,
  );

const isFirebaseConfigured = () =>
  hasExplicitCredentials() || hasApplicationDefaultCredentials();

const getFirebaseApp = () => {
  if (getApps().length > 0) return getApp();

  if (hasExplicitCredentials()) {
    return initializeApp({
      credential: cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: getPrivateKey(),
      }),
      projectId: process.env.FIREBASE_PROJECT_ID,
    });
  }

  if (hasApplicationDefaultCredentials()) {
    return initializeApp({
      credential: applicationDefault(),
      projectId:
        process.env.FIREBASE_PROJECT_ID ||
        process.env.GOOGLE_CLOUD_PROJECT ||
        process.env.GCLOUD_PROJECT,
    });
  }

  throw new Error(
    "Firebase Admin credentials are not configured. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY, or GOOGLE_APPLICATION_CREDENTIALS.",
  );
};

const getFirebaseMessaging = () => getMessaging(getFirebaseApp());

module.exports = {
  getFirebaseApp,
  getFirebaseMessaging,
  isFirebaseConfigured,
};
