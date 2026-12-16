const client = require("../client");
const email = require("../../helper/email");
const prettyDate = require("../../helper/prettyDate");
const key = require("./key");

const DAY_MS = 24 * 60 * 60 * 1000;

// How long before its deletion a customer is warned, and the least notice
// they ever get: a warning sent late pushes the deletion back
const WARNING_MS = 7 * DAY_MS;

// A warning is about one closure: the one whose deletion date it was sent
// for. A due date that moved by less than this (a payment retry nudging an
// overdue schedule) is the same closure; a new closure is a billing period
// or more away.
const SAME_CLOSURE_MS = WARNING_MS;

// A warning whose date passed this long ago without the account being
// deleted is stale (the removal was held, then the account changed): the
// customer is warned again before anything is deleted
const STALE_MS = 14 * DAY_MS;

// Held while a send is in progress, longer than any send
const CLAIM_MS = 10 * 60 * 1000;

// The record outlives any closed account: a deleted account takes it with
// it (models/user/remove), and a closing or reopened one clears it
// (models/user/disable, models/user/enable)
const RECORD_SECONDS = 365 * 24 * 60 * 60;

// { sentAt, deletesAt, deleteAfter } in ms, or null if this account was
// never warned since it last closed. deletesAt is the due date the warning
// was sent for, deleteAfter the date it gave.
async function record(uid) {
  const value = await client.get(key.deletionWarning(uid));
  if (!value) return null;

  try {
    const parsed = JSON.parse(value);
    if (typeof parsed.deleteAfter !== "number") return null;
    if (typeof parsed.deletesAt !== "number") return null;
    return parsed;
  } catch (err) {
    return null;
  }
}

// Whether a warning record is about the closure now due for deletion at
// dueAt (ms), and still current
function matches(warning, dueAt, now) {
  now = now || Date.now();

  if (!warning || !dueAt) return false;
  if (Math.abs(warning.deletesAt - dueAt) >= SAME_CLOSURE_MS) return false;
  if (now > warning.deleteAfter + STALE_MS) return false;

  return true;
}

// The record of the warning for the closure due for deletion at dueAt, or
// null if that closure has not been warned
async function current(uid, dueAt, now) {
  const warning = await record(uid);
  return matches(warning, dueAt, now) ? warning : null;
}

// Whether a closed account due for deletion at dueAt (ms) should be warned
// now: from a week before, if it hasn't been warned of this closure yet
async function due(uid, dueAt, now) {
  now = now || Date.now();

  if (!uid || !dueAt) return false;
  if (now < dueAt - WARNING_MS) return false;

  return !(await current(uid, dueAt, now));
}

// True when the email module's result shows a message went out: Mailgun
// gives each one an id. In development, or without Mailgun, nothing is sent
// and the result has none.
function wasSent(result) {
  return (
    Array.isArray(result) &&
    result.some(function (body) {
      return Boolean(body && body.id);
    })
  );
}

// Emails a closed account that Blot will delete it, once per closure, from a
// week before deletesAt (ms). The date the email gives is the one Blot
// keeps to: at least a week after the email, whenever it goes. The record is
// written only once Mailgun has accepted the email, under a short claim so
// concurrent runs don't both send; a failed or skipped send releases the
// claim for the next run and rejects. A crash between the send and the
// record can send it twice, which beats deleting an account that was never
// warned. Resolves to whether this call sent it.
async function send(user, deletesAt, now) {
  now = now || Date.now();

  if (!user || !user.uid) return false;
  if (!(await due(user.uid, deletesAt, now))) return false;

  const durable = key.deletionWarning(user.uid);
  const claim = key.deletionWarningClaim(user.uid);

  const won = await client.set(claim, "1", { NX: true, PX: CLAIM_MS });
  if (!won) return false;

  try {
    // Another run may have sent it and released its claim in between
    if (await current(user.uid, deletesAt, now)) return false;

    const deleteAfter = Math.max(deletesAt, now + WARNING_MS);

    const result = await email.DELETION_WARNING(user.uid, {
      deletion: prettyDate(deleteAfter),
    });

    if (!wasSent(result))
      throw new Error("The deletion warning was not sent: no Mailgun id");

    await client.set(
      durable,
      JSON.stringify({
        sentAt: now,
        deletesAt: deletesAt,
        deleteAfter: deleteAfter,
      }),
      { EX: RECORD_SECONDS }
    );

    return true;
  } finally {
    await client.del(claim);
  }
}

// Why an account due for deletion at dueAt (ms) may not be deleted yet, or
// null if it may: only once this closure has been warned and the date the
// warning gave has come
async function holdReason(uid, dueAt, now) {
  now = now || Date.now();

  const warning = await current(uid, dueAt, now);

  if (!warning) return "it has not been warned of its deletion yet";

  if (warning.deleteAfter > now)
    return (
      "its deletion warning gave " + new Date(warning.deleteAfter).toISOString()
    );

  return null;
}

// Whether Blot may delete an account due for deletion at dueAt now
async function allowsDeletion(uid, dueAt, now) {
  return (await holdReason(uid, dueAt, now)) === null;
}

// A closing or reopened account starts again: it is warned afresh
async function clear(uid) {
  await client.del([key.deletionWarning(uid), key.deletionWarningClaim(uid)]);
}

module.exports = {
  allowsDeletion: allowsDeletion,
  clear: clear,
  current: current,
  due: due,
  holdReason: holdReason,
  matches: matches,
  record: record,
  send: send,
  STALE_MS: STALE_MS,
  WARNING_MS: WARNING_MS,
};
