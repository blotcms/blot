// A site's password (#3207). Only a scrypt hash is stored, in its own key
// (key.password), never on the blog record: the record reaches templates
// (extend.js), exports and the dashboard, and the hash must reach none of
// them. The record holds accessVersion instead, a random string that is
// empty while the site is public and changes whenever the password is set,
// changed or turned off, or everyone is signed out.
//
// A visitor who enters the password gets a cookie holding the site's access
// token, an HMAC of the blog ID and accessVersion. Node compares the cookie
// with the token; the proxy, which holds no secret, compares a SHA-256 of
// the cookie with the Blot-Access header Node stored with each cached page
// (proxy/config/diskcache.lua). A new accessVersion makes every cookie stop
// matching at once, and Blog.set purges the cached pages marked with the old
// hash.

const crypto = require("crypto");
const { promisify } = require("util");
const client = require("models/client");
const config = require("config");
const key = require("./key");
const set = require("./set");

const scrypt = promisify(crypto.scrypt);

// Site passwords are shared and often short, so there is no minimum
const MAX_LENGTH = 200;

// scrypt runs on libuv's threadpool, so checking a password never blocks
// the event loop of a process serving pages (bcryptjs, used for account
// passwords, would for ~70 ms). N=2^15 takes about 50 ms and 32 MB.
const N = 32768;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const MAXMEM = 64 * 1024 * 1024;

// The token's secret, kept apart from the session secret it is derived from
const SECRET = crypto
  .createHmac("sha256", String(config.session.secret || ""))
  .update("site-access")
  .digest();

function validate(password) {
  if (typeof password !== "string" || password === "") {
    const err = new Error("Enter a password");
    err.code = "EMPTY";
    throw err;
  }

  if (password.length > MAX_LENGTH) {
    const err = new Error(
      "Use a password of " + MAX_LENGTH + " characters or fewer"
    );
    err.code = "TOO_LONG";
    throw err;
  }
}

// "scrypt$N$r$p$salt$hash", salt and hash in base64
async function hash(password) {
  validate(password);

  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, KEY_LENGTH, {
    N,
    r: R,
    p: P,
    maxmem: MAXMEM,
  });

  return [
    "scrypt",
    N,
    R,
    P,
    salt.toString("base64"),
    derived.toString("base64"),
  ].join("$");
}

async function verify(password, stored) {
  if (typeof password !== "string" || typeof stored !== "string") return false;
  if (password === "" || password.length > MAX_LENGTH) return false;

  const parts = stored.split("$");

  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");

  if (!n || !r || !p || !expected.length) return false;

  const derived = await scrypt(password, salt, expected.length, {
    N: n,
    r,
    p,
    maxmem: MAXMEM,
  });

  return crypto.timingSafeEqual(derived, expected);
}

function newAccessVersion() {
  return crypto.randomBytes(12).toString("base64url");
}

// The cookie's value for a protected blog, or "" for a public one
function token(blog) {
  if (!blog || !blog.id || !blog.accessVersion) return "";

  return crypto
    .createHmac("sha256", SECRET)
    .update(blog.id + ":" + blog.accessVersion)
    .digest("base64url");
}

// What the proxy compares with a SHA-256 of the visitor's cookie
function tokenHash(blog) {
  const value = token(blog);

  if (!value) return "";

  return crypto.createHash("sha256").update(value).digest("hex");
}

// Whether a cookie value lets a visitor in
function allows(blog, cookie) {
  const expected = token(blog);

  if (!expected || typeof cookie !== "string") return false;

  const a = Buffer.from(cookie);
  const b = Buffer.from(expected);

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isProtected(blog) {
  return !!(blog && blog.accessVersion);
}

// Sets or changes the password. Rejects with err.code EMPTY or TOO_LONG.
async function setPassword(blogID, password) {
  const stored = await hash(password);

  // The hash first: a visitor who meets the new accessVersion can then
  // always be checked against the password that goes with it
  await client.set(key.password(blogID), stored);
  await set(blogID, { accessVersion: newAccessVersion() });
}

async function check(blogID, password) {
  const stored = await client.get(key.password(blogID));

  if (!stored) return false;

  return verify(password, stored);
}

// Makes everyone enter the password again, keeping it
async function signOutEveryone(blogID) {
  const stored = await client.get(key.password(blogID));

  if (!stored) return;

  await set(blogID, { accessVersion: newAccessVersion() });
}

// Turns protection off. The record first, so the site is never protected
// without a password to enter.
async function clear(blogID) {
  await set(blogID, { accessVersion: "" });
  await client.del(key.password(blogID));
}

module.exports = {
  MAX_LENGTH,
  hash,
  verify,
  token,
  tokenHash,
  allows,
  isProtected,
  set: setPassword,
  check,
  signOutEveryone,
  clear,
};
