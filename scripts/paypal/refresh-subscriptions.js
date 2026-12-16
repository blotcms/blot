// Refreshes the PayPal subscription stored on every PayPal customer's
// account from PayPal's own view. The daily subscription lifecycle run
// reads missed payments from the stored record, which a missed webhook can
// leave stale, and a stale one can make a paying customer look long
// overdue. Run it before the deploy that gives PayPal missed payments a
// grace period, so the first lifecycle run after it reads fresh records.
//
// It only saves the record: it closes, reopens and emails nobody. The next
// webhook or lifecycle run acts on what it saved.
//
//   node scripts/paypal/refresh-subscriptions.js           dry run: counts
//   node scripts/paypal/refresh-subscriptions.js --apply   saves them
//   node scripts/paypal/refresh-subscriptions.js --apply --restart
//
// Resumable: with --apply it remembers the last account it saved, and a
// re-run carries on after it; --restart starts from the first. Safe to
// re-run from the start too, since saving PayPal's view again changes
// nothing. Exits 0 unless an account failed.
//
// On the production host:
//
//   docker exec -u 1000 blot-blue node scripts/paypal/refresh-subscriptions.js --apply
const User = require("../../app/models/user");
const client = require("../../app/models/client");
const paypalAPI = require("../../app/helper/paypal");
const subscriptionLifecycle = require("../../app/models/user/subscriptionLifecycle");

const CURSOR = "scripts:paypal-refresh-subscriptions:cursor";
const CURSOR_SECONDS = 7 * 24 * 60 * 60;

function overdueSince(paypal) {
  return subscriptionLifecycle.paypalOverdueStartedAtMs(paypal) || null;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const restart = args.includes("--restart");

  if (args.some((arg) => arg !== "--apply" && arg !== "--restart")) {
    console.error(
      "Usage: node scripts/paypal/refresh-subscriptions.js [--apply] [--restart]"
    );
    process.exit(2);
  }

  console.log(
    apply
      ? "Saving PayPal's view of each PayPal subscription"
      : "Dry run: nothing is saved (pass --apply to save)"
  );

  if (restart) await client.del(CURSOR);

  const after = apply ? await client.get(CURSOR) : null;
  if (after) console.log("Carrying on after", after);

  const counts = {
    paypal: 0,
    unchanged: 0,
    changed: 0,
    overdueChanged: 0,
    missing: 0,
    skipped: 0,
    failed: 0,
  };

  const uids = ((await User.getAllIds()) || []).sort();

  for (const uid of uids) {
    if (after && uid <= after) {
      counts.skipped++;
      continue;
    }

    try {
      const user = await User.getById(uid);
      const id = user && user.paypal && user.paypal.id;
      if (!id) continue;

      counts.paypal++;

      const response = await paypalAPI.request(
        "GET",
        paypalAPI.subscriptionPath(id)
      );

      if (response.status === 404) {
        counts.missing++;
        console.log(uid, id, "PayPal has no such subscription, left alone");
        continue;
      }

      const live = response.body;

      if (
        response.status !== 200 ||
        !live ||
        live.id !== id ||
        typeof live.status !== "string"
      )
        throw new Error("PayPal lookup failed: " + response.status);

      if (JSON.stringify(live) === JSON.stringify(user.paypal)) {
        counts.unchanged++;
      } else {
        counts.changed++;

        const before = overdueSince(user.paypal);
        const now = overdueSince(live);

        if (before !== now) {
          counts.overdueChanged++;
          console.log(
            uid,
            id,
            "overdue since",
            before ? new Date(before).toISOString() : "never",
            "->",
            now ? new Date(now).toISOString() : "never",
            "status",
            user.paypal.status,
            "->",
            live.status
          );
        }

        if (apply) await User.set(uid, { paypal: live });
      }

      // Not past an account that failed, so a re-run tries it again
      if (apply && !counts.failed)
        await client.set(CURSOR, uid, {
          EX: CURSOR_SECONDS,
        });
    } catch (err) {
      counts.failed++;
      console.error(uid, "failed:", err.message);
    }
  }

  if (apply && !counts.failed) await client.del(CURSOR);

  console.log(JSON.stringify(counts));
  return counts;
}

if (require.main === module) {
  main().then(
    (counts) => process.exit(counts.failed ? 1 : 0),
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
}

module.exports = main;
