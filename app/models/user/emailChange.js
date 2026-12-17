const crypto = require("crypto");
const client = require("../client");
const key = require("./key");

// A change of the account's email waiting for the new address to confirm it
// (dashboard/account/email.js). The link carries a random token; Redis keeps
// only its SHA-256, so someone who can read the database can't use a pending
// link. It works once and lapses after an hour.
//
// email_change:<sha256 of token>, a string: JSON { uid, email }
const TTL_SECONDS = 60 * 60;

const TOKEN = /^[a-f0-9]{64}$/;

function tokenKey(token) {
  return key.emailChange(
    crypto.createHash("sha256").update(token).digest("hex")
  );
}

// Resolves to the token for the link
async function create(uid, email) {
  const token = crypto.randomBytes(32).toString("hex");

  await client.set(tokenKey(token), JSON.stringify({ uid, email }), {
    EX: TTL_SECONDS,
  });

  return token;
}

function parse(value) {
  if (!value) return null;

  try {
    return JSON.parse(value);
  } catch (err) {
    return null;
  }
}

// The pending change, as { uid, email }, or null when there is none: never
// made, expired or already used
async function get(token) {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;

  return parse(await client.get(tokenKey(token)));
}

// Takes the pending change, so the link can't be used again: resolves to
// { uid, email } for the one request that gets it, null for any other
async function claim(token) {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;

  return parse(await client.getDel(tokenKey(token)));
}

module.exports = { create, get, claim, TTL_SECONDS };
