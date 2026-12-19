require("dotenv").config();
(async () => {
  const m = require("mongoose");
  await m.connect(process.env.MONGO_URI);
  const c = m.connection.db;
  const bcrypt = require("bcryptjs");
  const hash = await bcrypt.hash("SI_SECRET_PASSWORD_1XW5FTGP", 10);
  await c
    .collection("users")
    .updateOne({ PhoneNumber: "+233550554128" }, { $set: { password: hash } });
  const doc = await c
    .collection("users")
    .findOne({ PhoneNumber: "+233550554128" }, { projection: { password: 1 } });
  console.log(
    "match:",
    await bcrypt.compare("SI_SECRET_PASSWORD_1XW5FTGP", doc.password),
  );
  await m.disconnect();
})();
