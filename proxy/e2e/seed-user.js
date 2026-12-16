// Runs inside the Blot app container. Usage:
// node seed-user.js <email> <password>
// The app's directory in the image. The script is copied to /tmp on its own,
// so app modules are required by absolute path
const APP = "/usr/src/app/app/";
const User = require(APP + "models/user");

const email = process.argv[2];
const password = process.argv[3];

if (!email || !password) {
  console.error("usage: node seed-user.js <email> <password>");
  process.exit(1);
}

(async () => {
  const hash = await User.hashPassword(password);
  const user = await User.create(email, hash, {}, {});
  console.log("seeded user", user.uid, email);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
