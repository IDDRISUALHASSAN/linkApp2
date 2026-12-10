# LinkApp backend

## Push notifications: Firebase Cloud Messaging

The backend sends push notifications through Firebase Cloud Messaging (FCM) using the Firebase Admin SDK. Expo push tokens are no longer accepted or sent by the server. The legacy Expo fields remain in the user model only until the mobile rollout is complete.

### Required server configuration

Set these values in the deployment secret store or a local `.env` file:

```dotenv
FIREBASE_PROJECT_ID=linkapp-7286c
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-...@linkapp-7286c.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\\n...\\n-----END PRIVATE KEY-----\\n"
```

The alternative is a managed service-account file with:

```dotenv
GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/firebase-service-account.json
GOOGLE_CLOUD_PROJECT=linkapp-7286c
```

Never commit a service-account JSON file, private key, or `.env` file. The credential pasted during setup must be revoked and replaced before production use. Enable the Firebase Cloud Messaging API for the project in the Firebase Console.

### Mobile token contract

After login, the mobile client obtains an FCM registration token and registers it with the authenticated LinkApp JWT:

```http
POST /push-token
Authorization: Bearer <linkapp-jwt>
Content-Type: application/json

{"fcmToken":"<current-fcm-registration-token>"}
```

The server derives the account from the JWT; do not send a phone number to select the account. Call the same endpoint whenever Firebase reports a refreshed token. On logout or device removal:

```http
DELETE /push-token
Authorization: Bearer <linkapp-jwt>
Content-Type: application/json

{"fcmToken":"<token-being-removed>"}
```

`POST /save-token` remains as an authenticated compatibility alias for clients that still use the old route name, but it accepts an FCM token only. `/send-notification` is an authenticated self-test and can target only a token registered to that user.

The mobile build must include Firebase Messaging support and request notification permission where required by the platform. The backend cannot obtain an FCM token on behalf of the mobile client.

### Socket.IO authentication

Socket.IO connections must authenticate with the LinkApp JWT returned at login:

```js
const socket = io("https://linkapp2.onrender.com", {
  auth: { token: linkappJwt },
});
```

Unauthenticated or expired sessions are rejected. The server derives the account identity from the JWT; identity fields such as `phoneNumber` and `from` in socket event payloads are not trusted. For example, request chat history with `{ to: recipientPhoneNumber }`.

### Delivery behavior

- Social events: like, comment, reply, comment like, and follow.
- Messaging events: text files and inquiry notifications.
- Push is skipped while a recipient is actively viewing the relevant chat.
- `notificationPrefs.all`, `messages`, and `inquiries` are honored.
- Invalid or unregistered FCM tokens are removed from the owning user.
- Push provider failures are logged without failing a saved message or committed social action.
- Notification history and Socket.IO notification events remain available independently of push delivery.

### Local validation

```powershell
npm test
node --check config/firebaseAdmin.js
node --check notificationHelper.js
node --check server.js
```

The helper test intentionally verifies that an unconfigured local environment returns a controlled `not_configured` result. To test a real device, configure Firebase credentials and set `PUSH_TRACE_USER_ID` to one user before running:

```powershell
$env:PUSH_TRACE_USER_ID="<one-user-id>"
node scripts/pushTrace.js
```

The trace script refuses to broadcast. After all mobile clients have migrated, clear old Expo fields explicitly:

```powershell
$env:CONFIRM_CLEAR_EXPO_TOKENS="1"
node scripts/clearExpoTokens.js
```
