var crypto = require("crypto");
var ensure = require("helper/ensure");
var client = require("models/client");
var key = require("../key");
var getById = require("../getById");
var set = require("../set");
var otp = require("./otp");
var secret = require("./secret");

// Two-factor authentication with an authenticator app. The user record
// holds whether it is on (totpEnabled) and the encrypted secret
// (totpSecret). Unused backup codes are a Redis set of their hashes beside
// it, so using one is a single SREM, and codes already used are remembered
// with SET NX until they expire.

var BACKUP_CODE_COUNT = 10;

// "3f9a2-1c8be": 40 random bits, grouped for reading aloud or typing
function newBackupCode() {
  var raw = crypto.randomBytes(5).toString("hex");
  return raw.slice(0, 5) + "-" + raw.slice(5);
}

// Spaces and dashes, and letter case, don't matter when typing a code
function canonical(code) {
  return String(code || "")
    .replace(/[\s-]/g, "")
    .toLowerCase();
}

async function writeBackupCodes(uid) {
  var codes = [];
  for (var i = 0; i < BACKUP_CODE_COUNT; i++) codes.push(newBackupCode());

  var hashes = codes.map(function (code) {
    return secret.hashBackupCode(uid, canonical(code));
  });

  await client
    .multi()
    .del(key.totpBackupCodes(uid))
    .sAdd(key.totpBackupCodes(uid), hashes)
    .exec();

  return codes;
}

// Records that a code from the app was used, so it can't be used again
// while it is still valid. Resolves false if it already was.
async function claimCode(uid, code) {
  var result = await client.set(key.totpUsedCode(uid, code), "1", {
    NX: true,
    PX: otp.VALID_FOR_MS + 30 * 1000,
  });

  return result === "OK";
}

// Turns two-factor authentication on with a secret the user has just
// confirmed. Resolves with their new backup codes, shown once.
async function enable(uid, plainSecret) {
  ensure(uid, "string").and(plainSecret, "string");

  var codes = await writeBackupCodes(uid);

  await set(uid, {
    totpEnabled: true,
    totpSecret: secret.encrypt(plainSecret),
  });

  return codes;
}

async function disable(uid) {
  ensure(uid, "string");

  await set(uid, { totpEnabled: false, totpSecret: "" });
  await client.del(key.totpBackupCodes(uid));
}

// Replaces any unused backup codes with new ones
async function regenerateBackupCodes(uid) {
  ensure(uid, "string");
  return writeBackupCodes(uid);
}

async function countBackupCodes(uid) {
  ensure(uid, "string");
  return client.sCard(key.totpBackupCodes(uid));
}

// Checks a code typed at log-in: first as a code from the app, then as a
// backup code. Resolves "app", "backup" or false. Each code works once.
async function check(uid, code) {
  ensure(uid, "string");

  code = canonical(code);

  if (!code) return false;

  var user = await getById(uid);

  if (!user || !user.totpEnabled) return false;

  var plainSecret = null;

  try {
    plainSecret = secret.decrypt(user.totpSecret);
  } catch (err) {
    // The app stops working, but backup codes still do. Logged so the
    // maintainer notices a wrong BLOT_TOTP_ENCRYPTION_SECRET before
    // anyone runs out of backup codes.
    console.error("Could not decrypt the two-factor secret of", uid, err);
  }

  if (plainSecret && otp.verify(plainSecret, code)) {
    return (await claimCode(uid, code)) ? "app" : false;
  }

  var removed = await client.sRem(
    key.totpBackupCodes(uid),
    secret.hashBackupCode(uid, code)
  );

  return removed ? "backup" : false;
}

module.exports = {
  canonical: canonical,
  generateSecret: otp.generateSecret,
  keyUri: otp.keyUri,
  verify: otp.verify,
  encryptSecret: secret.encrypt,
  decryptSecret: secret.decrypt,
  claimCode: claimCode,
  enable: enable,
  disable: disable,
  regenerateBackupCodes: regenerateBackupCodes,
  countBackupCodes: countBackupCodes,
  check: check,
};
