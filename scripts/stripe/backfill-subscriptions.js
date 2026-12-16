// Rereads every stored Stripe subscription at the app's API version
// (helper/stripe's API_VERSION) and stores it again, so that every user's
// record has the shape that version returns: the plan, quantity and billing
// period on the subscription's item as well as at the top level, where
// toStored copies them.
//
// Records stored before the upgrade have the account's default version's
// shape (2011-11-17) and still read correctly, so the backfill isn't urgent.
// Run it once after the cutover in the upgrade's Deployment plan.
//
// It only rewrites user.subscription. It never sends email, never enables
// or disables an account and never changes anything at Stripe. A
// subscription Stripe no longer has, or has ended, is left as it is, the
// same as the webhook leaves it, and printed if it isn't stored as ended.
//
// For each record it compares the fields Blot reads (status, period end,
// quantity, plan, cancellation) before and after. A difference there is
// more than a change of shape, perhaps a missed webhook, so it is printed
// for a person to look at, and it is written on --apply like the rest.
//
// Safe to run again: it only writes a record that differs from what Stripe
// returns now. It logs the user it has reached every 100 users, and
// --from <uid> starts from there in the sorted list of users.
//
// Dry run by default. Pass --apply to write.
// Usage: node scripts/stripe/backfill-subscriptions.js [--apply] [--from uid]

const User = require("../../app/models/user");
const stripe = require("../../app/helper/stripe");

// Stripe allows 100 requests a second in live mode; stay well under it so
// the dashboard and webhooks keep their share.
const PAUSE = 50;

const FIELDS = {
  status: (s) => s.status,
  current_period_end: (s) => s.current_period_end,
  quantity: (s) => s.quantity,
  "plan.id": (s) => s.plan && s.plan.id,
  "plan.amount": (s) => s.plan && s.plan.amount,
  "plan.interval": (s) => s.plan && s.plan.interval,
  // 2011-11-17 leaves out false and null fields
  cancel_at_period_end: (s) => !!s.cancel_at_period_end,
  customer: (s) => s.customer,
};

function differences(stored, latest) {
  const diff = {};

  for (const [name, read] of Object.entries(FIELDS)) {
    const before = read(stored);
    const after = read(latest);
    if (before !== after) diff[name] = [before, after];
  }

  return diff;
}

function missing(err) {
  return err && err.code === "resource_missing";
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function backfill({
  apply = false,
  from = "",
  pause = PAUSE,
  log = console.log,
} = {}) {
  const client = stripe.client();

  if (!client) throw new Error("Stripe isn't configured");

  const totals = {
    users: 0,
    unchanged: 0,
    missing: 0,
    reshaped: 0,
    changed: 0,
    written: 0,
    failed: 0,
  };

  const uids = (await User.getAllIds()).sort();

  for (const uid of uids) {
    if (from && uid < from) continue;

    const user = await User.getById(uid);
    const stored = user && user.subscription;

    if (!stored || !stored.id || !stored.customer) continue;

    totals.users++;

    let latest;

    try {
      latest = await stripe.retrieveSubscription(stored.customer, stored.id);
      await sleep(pause);
    } catch (err) {
      await sleep(pause);

      if (missing(err)) {
        totals.missing++;
        if (stored.status !== "canceled")
          log(
            uid,
            stored.id,
            "ended or missing at Stripe, stored as",
            stored.status
          );
        continue;
      }

      totals.failed++;
      log(uid, stored.id, "failed:", err.message);
      continue;
    }

    latest = stripe.toStored(latest);

    if (JSON.stringify(latest) === JSON.stringify(stored)) {
      totals.unchanged++;
      continue;
    }

    const diff = differences(stored, latest);

    if (Object.keys(diff).length) {
      totals.changed++;
      log(uid, stored.id, "changed:", JSON.stringify(diff));
    } else {
      totals.reshaped++;
    }

    if (totals.users % 100 === 0) log("Reached", uid);

    if (!apply) continue;

    try {
      await User.set(uid, { subscription: latest });
      totals.written++;
    } catch (err) {
      totals.failed++;
      log(uid, stored.id, "write failed:", err.message);
    }
  }

  return totals;
}

module.exports = backfill;
module.exports.differences = differences;

if (require.main === module) {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const fromIndex = args.indexOf("--from");
  const from = fromIndex > -1 ? args[fromIndex + 1] : "";

  backfill({ apply, from })
    .then((totals) => {
      console.log(apply ? "Applied:" : "Dry run:", JSON.stringify(totals));
      if (!apply) console.log("Pass --apply to write.");
      process.exit(totals.failed ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
