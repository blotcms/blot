var crypto = require("crypto");
var client = require("models/client");
var key = require("./key");

// A transfer the owner has offered and the recipient hasn't accepted yet
// (dashboard/site/transfer.js, dashboard/account/transfer.js). A site has at
// most one: offering another replaces it. Both keys expire after a week, so
// an unanswered offer lapses by itself.
//
// transfer:<token>, a string: JSON { blogID, from, email, at }
// blog:<id>:transfer, a string: the token, so the site's page can show and
// cancel its offer. Under blog:<id>: so deleting the site removes it.
var TTL_SECONDS = 7 * 24 * 60 * 60;

var TOKEN = /^[a-f0-9]{48}$/;

function tokenKey(token) {
  return "transfer:" + token;
}

// Resolves to the new offer's token
async function create(blogID, fromUid, email) {
  var token = crypto.randomBytes(24).toString("hex");
  var former = await client.get(key.transfer(blogID));
  var record = JSON.stringify({
    blogID: blogID,
    from: fromUid,
    email: email,
    at: Date.now(),
  });

  var multi = client.multi();
  if (former) multi.del(tokenKey(former));
  multi.set(tokenKey(token), record, { EX: TTL_SECONDS });
  multi.set(key.transfer(blogID), token, { EX: TTL_SECONDS });
  await multi.exec();

  return token;
}

// The offer for this token, as { token, blogID, from, email, at }, or null
// when there is none: never made, expired, cancelled, replaced or accepted
async function get(token) {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;

  var value = await client.get(tokenKey(token));
  if (!value) return null;

  var record;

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
  var token = await client.get(key.transfer(blogID));
  return token ? await get(token) : null;
}

async function cancel(blogID) {
  var token = await client.get(key.transfer(blogID));
  var multi = client.multi();
  if (token) multi.del(tokenKey(token));
  multi.del(key.transfer(blogID));
  await multi.exec();
}

// Takes the offer for its acceptance: resolves to true for the one request
// that gets it, false if it was already taken, cancelled or replaced
async function claim(record) {
  var taken = await client.del(tokenKey(record.token));
  if (!taken) return false;

  // The site's pointer goes too, unless a new offer replaced it meanwhile
  if ((await client.get(key.transfer(record.blogID))) === record.token)
    await client.del(key.transfer(record.blogID));

  return true;
}

module.exports = {
  create: create,
  get: get,
  pending: pending,
  cancel: cancel,
  claim: claim,
  TTL_SECONDS: TTL_SECONDS,
};
