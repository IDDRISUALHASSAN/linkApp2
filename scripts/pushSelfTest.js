// One-shot credential sanity check: acquires an OAuth token via the service
// account and prints result. Does NOT send any push.
require("dotenv").config();
const { getFirebaseApp } = require("../config/firebaseAdmin");

const run = async () => {
  const app = getFirebaseApp();
  const credential = app.options.credential;
  const token = await credential.getAccessToken();
  console.log("OAuth token acquired:", token.token ? "YES" : "NO");
  console.log("scopes:", token.scopes);
  console.log("expires at:", token.expirationTime);
};
run().catch((e) => {
  console.error("SELF-TEST FAILED:", e.message || e);
  process.exitCode = 1;
});
