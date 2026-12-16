const crypto = require("crypto");
const ensure = require("../../../helper/ensure");
const client = require("../../client");
const key = require("../key");
const otp = require("./otp");
const secret = require("./secret");

// Two-factor authentication with an authenticator app. It is on while the
// account has an encrypted secret (key.totpSecret). Unused backup codes are
// a Redis set of their hashes beside it, so using one is a single SREM, and
// codes already used are remembered with SET NX until they expire.

const BACKUP_CODE_COUNT = 10;

// "3f9a2-1c8be": 40 random bits, grouped for reading aloud or typing
function newBackupCode() {
  const raw = crypto.randomBytes(5).toString("hex");
  return raw.slice(0, 5) + "-" + raw.slice(5);
}

// Spaces and dashes, and letter case, don't matter when typing a code
function canonical(code) {
  return String(code || "")
    .replace(/[\s-]/g, "")
    .toLowerCase();
}

function newBackupCodes(uid) {
  const codes = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i++) codes.push(newBackupCode());

  const hashes = codes.map(function (code) {
    return secret.hashBackupCode(uid, canonical(code));
  });

  return { codes: codes, hashes: hashes };
}

async function isEnabled(uid) {
  ensure(uid, "string");
  return (await client.exists(key.totpSecret(uid))) === 1;
}

// Records that a code from the app was used, so it can't be used again
// while it is still valid. Resolves false if it already was.
async function claimCode(uid, code) {
  const result = await client.set(key.totpUsedCode(uid, code), "1", {
    NX: true,
    PX: otp.VALID_FOR_MS + 30 * 1000,
  });

  return result === "OK";
}

// Turns two-factor authentication on with a secret the user has just
// confirmed. Resolves with their new backup codes, shown once.
async function enable(uid, plainSecret) {
  ensure(uid, "string").and(plainSecret, "string");

  const backup = newBackupCodes(uid);

  await client
    .multi()
    .del(key.totpBackupCodes(uid))
    .sAdd(key.totpBackupCodes(uid), backup.hashes)
    .set(key.totpSecret(uid), secret.encrypt(plainSecret))
    .exec();

  return backup.codes;
}

async function disable(uid) {
  ensure(uid, "string");
  await client.del([key.totpSecret(uid), key.totpBackupCodes(uid)]);
}

// Replaces any unused backup codes with new ones
async function regenerateBackupCodes(uid) {
  ensure(uid, "string");

  const backup = newBackupCodes(uid);

  await client
    .multi()
    .del(key.totpBackupCodes(uid))
    .sAdd(key.totpBackupCodes(uid), backup.hashes)
    .exec();

  return backup.codes;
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

  const stored = await client.get(key.totpSecret(uid));

  if (!stored) return false;

  let plainSecret = null;

  try {
    plainSecret = secret.decrypt(stored);
  } catch (err) {
    // The app stops working, but backup codes still do. Logged so the
    // maintainer notices a wrong BLOT_TOTP_ENCRYPTION_SECRET before
    // anyone runs out of backup codes.
    console.error("Could not decrypt the two-factor secret of", uid, err);
  }

  if (plainSecret && otp.verify(plainSecret, code)) {
    return (await claimCode(uid, code)) ? "app" : false;
  }

  const removed = await client.sRem(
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
  isEnabled: isEnabled,
  enable: enable,
  disable: disable,
  regenerateBackupCodes: regenerateBackupCodes,
  countBackupCodes: countBackupCodes,
  check: check,
};
