const crypto = require("crypto");
const client = require("models/client");
const key = require("./key");

// A transfer the owner has offered and the recipient hasn't accepted yet
// (dashboard/site/transfer.js, dashboard/account/transfer.js). A site has at
// most one: offering another replaces it. Both keys expire after a week, so
// an unanswered offer lapses by itself.
//
// transfer:<token>, a string: JSON { blogID, from, email, at }
// blog:<id>:transfer, a string: the token, so the site's page can show and
// cancel its offer. Under blog:<id>: so deleting the site removes it.
const TTL_SECONDS = 7 * 24 * 60 * 60;

const TOKEN = /^[a-f0-9]{48}$/;

function tokenKey(token) {
  return "transfer:" + token;
}

// Resolves to the new offer's token
async function create(blogID, fromUid, email) {
  const token = crypto.randomBytes(24).toString("hex");
  const former = await client.get(key.transfer(blogID));
  const record = JSON.stringify({
    blogID: blogID,
    from: fromUid,
    email: email,
    at: Date.now(),
  });

  const multi = client.multi();
  if (former) multi.del([tokenKey(former), reservationKey(former)]);
  multi.set(tokenKey(token), record, { EX: TTL_SECONDS });
  multi.set(key.transfer(blogID), token, { EX: TTL_SECONDS });
  await multi.exec();

  return token;
}

// The offer for this token, as { token, blogID, from, email, at }, or null
// when there is none: never made, expired, cancelled, replaced or accepted
async function get(token) {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;

  const value = await client.get(tokenKey(token));
  if (!value) return null;

  let record;

  try {
    record = JSON.parse(value);
  } catch (err) {
    return null;
  }

  // Replaced by a later offer, or cancelled, for the same site
  if ((await client.get(key.transfer(record.blogID))) !== token) return null;

  record.token = token;
  return record;
}

// The site's offer, or null
async function pending(blogID) {
  const token = await client.get(key.transfer(blogID));
  return token ? await get(token) : null;
}

async function cancel(blogID) {
  const token = await client.get(key.transfer(blogID));
  const multi = client.multi();
  if (token) multi.del([tokenKey(token), reservationKey(token)]);
  multi.del(key.transfer(blogID));
  await multi.exec();
}

// Takes the offer for its acceptance: resolves to true for the one request
// that gets it, false if it was already taken, cancelled, replaced, or its
// site deleted (Blog.remove deletes the pointer with blog:<id>:*)
async function claim(record) {
  if ((await client.get(key.transfer(record.blogID))) !== record.token)
    return false;

  const taken = await client.del(tokenKey(record.token));
  if (!taken) return false;

  await client.del(reservationKey(record.token));

  // The site's pointer goes too, unless a new offer replaced it meanwhile
  if ((await client.get(key.transfer(record.blogID))) === record.token)
    await client.del(key.transfer(record.blogID));

  return true;
}

// While someone pays to accept an offer, which with 3D Secure takes a round
// trip through their bank, the owner can't cancel or replace it: otherwise
// they'd pay for a site they never get. Resolves to true when uid holds the
// reservation, newly or already (the bank's return); false when someone
// else does. It lapses by itself.
const RESERVE_SECONDS = 15 * 60;

function reservationKey(token) {
  return "transfer:" + token + ":accepting";
}

async function reserve(record, uid) {
  const reservation = reservationKey(record.token);
  const set = await client.set(reservation, uid, {
    NX: true,
    EX: RESERVE_SECONDS,
  });

  if (set) return true;

  return (await client.get(reservation)) === uid;
}

// Whether someone is paying to accept the site's offer right now
async function beingAccepted(blogID) {
  const token = await client.get(key.transfer(blogID));
  return Boolean(token && (await client.exists(reservationKey(token))));
}

module.exports = {
  create: create,
  get: get,
  pending: pending,
  cancel: cancel,
  claim: claim,
  reserve: reserve,
  beingAccepted: beingAccepted,
  TTL_SECONDS: TTL_SECONDS,
};
