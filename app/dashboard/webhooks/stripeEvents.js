// Handles each Stripe event once, whichever webhook endpoint delivers it.
//
// While Blot moves to a webhook endpoint pinned to a newer API version
// (#3096), the old and the new endpoint both deliver every event, with the
// same event id, so without this a renewal that failed would send OVERDUE
// twice. Stripe can also deliver one event more than once on its own.
//
// An event is claimed while it is handled and remembered once it has been.
// The claim expires, so an event whose handler died with the process (a
// deploy, say) is handled when Stripe retries it, and release() drops it
// at once when the handler fails, for the same reason.

var client = require("models/client");

var PREFIX = "stripe:webhook:event:";

// Longer than any handler takes
var CLAIM_SECONDS = 5 * 60;

// Longer than Stripe retries an event for (3 days)
var DONE_SECONDS = 7 * 24 * 60 * 60;

function key(id) {
  return PREFIX + id;
}

// Resolves to true when this delivery should handle the event, false when
// another delivery of it is being or has been handled. An event without an
// id (only possible unverified, in development) is always handled.
async function claim(id) {
  if (!id) return true;

  var result = await client.set(key(id), "handling", {
    NX: true,
    EX: CLAIM_SECONDS,
  });

  return result === "OK";
}

// The event was handled: deliveries of it from now on are acknowledged
// without handling it again
async function done(id) {
  if (!id) return;
  await client.set(key(id), "done", { EX: DONE_SECONDS });
}

// The event failed: let Stripe's retry handle it again
async function release(id) {
  if (!id) return;
  await client.del(key(id));
}

module.exports = { claim, done, release, key };
