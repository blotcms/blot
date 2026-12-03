// Makes PayPal match the price list (config/billing/prices.js): one plan per
// currency and interval. Creates the catalog product and the plans that are
// missing, and prints the plan ids to paste into the price list. It never
// changes an existing plan's price (update-pricing-schemes would reach the
// plan's subscribers): when an amount changes, clear its id in the list and
// run this again for a new plan.
//
// Talks to the sandbox unless --live. Dry-run unless --apply.
//
//   node --env-file=.env scripts/billing/paypal.js
//   node --env-file=.env scripts/billing/paypal.js --apply
//   node --env-file=data/paypal-live.env scripts/billing/paypal.js --live
//
// PayPal has no API to list a plan's subscribers: scripts/billing/subscribers.js
// counts them from Blot's accounts.
const reconcile = require("./lib/reconcile");
const paypalClient = require("./lib/paypal");

function label(want) {
  return (
    want.currency +
    " " +
    want.interval +
    "ly " +
    reconcile.toPaypalValue(want.amount, want.currency)
  );
}

function pasteLine(environment, want, id) {
  return (
    "  CURRENCIES." +
    want.currency +
    ".paypal." +
    want.interval +
    "." +
    environment +
    ' = "' +
    id +
    '"'
  );
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const apply = argv.includes("--apply");
  const environment = argv.includes("--live") ? "live" : "sandbox";

  const paypal = paypalClient.createClient({
    clientId: env.BLOT_PAYPAL_CLIENT_ID,
    secret: env.BLOT_PAYPAL_SECRET,
    environment,
  });

  console.log(
    "PayPal " +
      environment +
      " (" +
      paypal.base +
      ")" +
      (apply ? "" : " (dry run: pass --apply to write)")
  );

  const desired = reconcile.paypalDesired(environment, undefined, env);
  const existing = {
    product: await paypal.getProduct(
      require("../../config/billing/prices").PAYPAL_PRODUCT.id
    ),
    plans: await paypal.plans(),
  };

  const plan = reconcile.planPaypal(desired, existing);
  const paste = [];

  for (const ok of plan.ok)
    console.log("ok      " + label(ok.want) + " is " + ok.id);

  for (const problem of plan.problems)
    console.log(
      "PROBLEM " +
        label(problem.want) +
        ": plan " +
        problem.id +
        " is " +
        problem.reason +
        ". Not changed: clear its id in the price list to create a new plan"
    );

  for (const found of plan.found) {
    console.log("found   " + label(found.want) + " is " + found.id);
    paste.push(pasteLine(environment, found.want, found.id));
  }

  if (!plan.actions.length) console.log("Nothing to create");

  for (const action of plan.actions) {
    const what =
      action.type === "create_product"
        ? "create product " + action.body.id
        : "create plan " + label(action.want);

    console.log((apply ? "apply   " : "would   ") + what);
    if (!apply) continue;

    if (action.type === "create_product") {
      const product = await paypal.createProduct(action.body);
      console.log("        created product " + product.id);
      continue;
    }

    const created = await paypal.createPlan(
      action.body,
      [
        "blot",
        action.want.currency,
        action.want.interval,
        action.want.amount,
      ].join("-")
    );
    console.log("        created plan " + created.id);
    paste.push(pasteLine(environment, action.want, created.id));
  }

  if (paste.length) {
    console.log("\nPaste into config/billing/prices.js:");
    console.log(paste.join("\n"));
  }

  return plan;
}

module.exports = main;

if (require.main === module)
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err.message);
      process.exit(1);
    }
  );
