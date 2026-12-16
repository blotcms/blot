const crypto = require("crypto");
const config = require("../../../config");

// The authenticator secret is stored encrypted (AES-256-GCM) and backup
// codes as HMACs, both with a key derived from BLOT_TOTP_ENCRYPTION_SECRET.
// A copy of Redis alone then gives away neither.
//
// Each ciphertext starts with a version byte, so a future change of key can
// read old secrets with the old key and rewrite them.
const VERSION = 1;

let key;

function getKey() {
  if (key) return key;

  let base = config.security.totp_secret;

  if (!base) {
    // A key that changed between processes or restarts would stop every
    // authenticator app working, so production has no fallback: setting
    // up or checking a code fails until the secret is set.
    if (config.environment === "production")
      throw new Error("BLOT_TOTP_ENCRYPTION_SECRET is not set");

    base = "development-totp-secret";
  }

  key = crypto.scryptSync(base, "blot-totp-secret-encryption", 32);
  return key;
}

function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);

  return Buffer.concat([
    Buffer.from([VERSION]),
    iv,
    cipher.getAuthTag(),
    encrypted,
  ]).toString("base64");
}

function decrypt(ciphertext) {
  const buffer = Buffer.from(ciphertext, "base64");

  if (buffer[0] !== VERSION)
    throw new Error("Unknown two-factor secret version: " + buffer[0]);

  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getKey(),
    buffer.subarray(1, 13)
  );
  decipher.setAuthTag(buffer.subarray(13, 29));

  return Buffer.concat([
    decipher.update(buffer.subarray(29)),
    decipher.final(),
  ]).toString("utf8");
}

// Backup codes are random, so a keyed hash is enough and lets a code be
// found and removed in one SREM rather than compared against every bcrypt
// hash in turn.
function hashBackupCode(uid, code) {
  return crypto
    .createHmac("sha256", getKey())
    .update(uid + ":" + code)
    .digest("hex");
}

module.exports = {
  encrypt: encrypt,
  decrypt: decrypt,
  hashBackupCode: hashBackupCode,
};
