var client = require("models/client");
var email = require("helper/email");
var prettyDate = require("helper/prettyDate");
var key = require("./key");

var DAY_MS = 24 * 60 * 60 * 1000;

// How long before its deletion a customer is warned, and the least notice
// they ever get: a warning sent late pushes the deletion back
var WARNING_MS = 7 * DAY_MS;

// Held while a send is in progress, longer than any send
var CLAIM_MS = 10 * 60 * 1000;

// The record outlives any closed account: a deleted account takes it with
// it (models/user/remove), and a reopened one clears it (models/user/enable)
var RECORD_SECONDS = 365 * 24 * 60 * 60;

// { sentAt, deleteAfter } in ms, or null if this account was never warned
// since it last closed
async function record(uid) {
  var value = await client.get(key.deletionWarning(uid));
  if (!value) return null;

  try {
    var parsed = JSON.parse(value);
    if (typeof parsed.deleteAfter !== "number") return null;
    return parsed;
  } catch (err) {
    return null;
  }
}

// Emails a closed account that Blot will delete it, once, from a week before
// deletesAt (ms). The date the email gives is the one Blot keeps to: at
// least a week after the email, whenever it goes. The record is written
// only once the email has gone, under a short claim so concurrent runs
// don't both send; a failed send releases the claim for the next run. A
// crash between the send and the record can send it twice, which beats
// deleting an account that was never warned. Resolves to whether this call
// sent it.
async function send(user, deletesAt, now) {
  now = now || Date.now();

  if (!user || !user.uid || !deletesAt) return false;
  if (now < deletesAt - WARNING_MS) return false;

  var durable = key.deletionWarning(user.uid);
  var claim = key.deletionWarningClaim(user.uid);

  if (await record(user.uid)) return false;

  var won = await client.set(claim, "1", { NX: true, PX: CLAIM_MS });
  if (!won) return false;

  try {
    // Another run may have sent it and released its claim in between
    if (await record(user.uid)) return false;

    var deleteAfter = Math.max(deletesAt, now + WARNING_MS);

    await email.DELETION_WARNING(user.uid, {
      deletion: prettyDate(deleteAfter),
    });

    await client.set(
      durable,
      JSON.stringify({ sentAt: now, deleteAfter: deleteAfter }),
      { EX: RECORD_SECONDS }
    );

    return true;
  } finally {
    await client.del(claim);
  }
}

// Whether Blot may delete this account now: only once it has been warned
// and the date the warning gave has come
async function allowsDeletion(uid, now) {
  now = now || Date.now();

  var warning = await record(uid);

  return Boolean(warning && warning.deleteAfter <= now);
}

// Why an account may not be deleted yet, or null if it may
async function holdReason(uid, now) {
  now = now || Date.now();

  var warning = await record(uid);

  if (!warning) return "it has not been warned of its deletion yet";

  if (warning.deleteAfter > now)
    return (
      "its deletion warning gave " + new Date(warning.deleteAfter).toISOString()
    );

  return null;
}

// A reopened account starts again: if it closes later, it is warned again
async function clear(uid) {
  await client.del([key.deletionWarning(uid), key.deletionWarningClaim(uid)]);
}

module.exports = {
  allowsDeletion: allowsDeletion,
  clear: clear,
  holdReason: holdReason,
  record: record,
  send: send,
  WARNING_MS: WARNING_MS,
};
