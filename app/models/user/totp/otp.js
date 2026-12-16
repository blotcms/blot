const crypto = require("crypto");

// Time-based one-time passwords (RFC 6238) as authenticator apps make them:
// HMAC-SHA1, six digits, a new code every 30 seconds.
const STEP_SECONDS = 30;
const DIGITS = 6;

// A code from the step before or after the current one is still accepted,
// for a phone whose clock is a little off. So a code works for up to 90
// seconds, and claimCode() remembers used codes for longer than that.
const WINDOW = 1;
const VALID_FOR_MS = (2 * WINDOW + 1) * STEP_SECONDS * 1000;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = "";

  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31];

  return output;
}

function base32Decode(string) {
  let bits = 0;
  let value = 0;
  const bytes = [];

  string = string.toUpperCase().replace(/[\s=]/g, "");

  for (let i = 0; i < string.length; i++) {
    const index = ALPHABET.indexOf(string[i]);
    if (index === -1) throw new Error("Invalid base32 secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

// 160 bits, the length RFC 4226 recommends, as 32 base32 characters
function generateSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function generate(secret, now) {
  const counter = Math.floor(
    (now === undefined ? Date.now() : now) / 1000 / STEP_SECONDS
  );
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));

  const hmac = crypto
    .createHmac("sha1", base32Decode(secret))
    .update(message)
    .digest();

  const offset = hmac[hmac.length - 1] & 15;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % Math.pow(10, DIGITS);

  return String(code).padStart(DIGITS, "0");
}

function verify(secret, code, now) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return false;

  now = now === undefined ? Date.now() : now;

  for (let step = -WINDOW; step <= WINDOW; step++) {
    const expected = generate(secret, now + step * STEP_SECONDS * 1000);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(code)))
      return true;
  }

  return false;
}

// The otpauth:// address in the setup QR code. Apps show the issuer and
// the account's email address beside the code.
function keyUri(email, secret) {
  return (
    "otpauth://totp/" +
    encodeURIComponent("Blot:" + email) +
    "?secret=" +
    secret +
    "&issuer=Blot"
  );
}

module.exports = {
  generateSecret: generateSecret,
  generate: generate,
  verify: verify,
  keyUri: keyUri,
  VALID_FOR_MS: VALID_FOR_MS,
};
