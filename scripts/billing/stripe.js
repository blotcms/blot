// Makes Stripe match the price list (config/billing/prices.js): creates the
// Product and the Prices that are missing, and replaces a Price whose
// amounts changed with a new one that takes over its lookup_key. Existing
// Prices are never edited, so subscribers stay on what they pay. Then
// reports how many subscriptions pay each Price or Plan.
//
// Dry-run unless --apply. A live key also needs --live to write.
//
//   node --env-file=data/stripe-prices.env scripts/billing/stripe.js
//   node --env-file=data/stripe-prices.env scripts/billing/stripe.js --apply
//
// Flags: --apply, --live, --no-count (skip the subscriber count)
const reconcile = require("./lib/reconcile");
const stripeClient = require("./lib/stripe");

function summarise(action) {
  if (action.type === "create_product")
    return "create product " + action.params.id;

  const params = action.params;
  const others = Object.entries(params.currency_options)
    .map(([currency, option]) => currency + " " + option.unit_amount)
    .join(", ");

  return (
    "create price " +
    action.lookup_key +
    " (" +
    action.reason +
    "): usd " +
    params.unit_amount +
    " a " +
    params.recurring.interval +
    "; " +
    others +
    (action.replaces
      ? "\n    and move " + action.lookup_key + " from " + action.replaces
      : "")
  );
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const apply = argv.includes("--apply");
  const key = stripeClient.keyFromEnv(env);
  const stripe = stripeClient.createClient(key);

  console.log(
    "Stripe " +
      stripe.mode +
      " mode, API version " +
      stripe.apiVersion +
      (apply ? "" : " (dry run: pass --apply to write)")
  );

  if (apply && stripe.mode === "live" && !argv.includes("--live"))
    throw new Error("This is a live key: pass --live as well as --apply");

  const desired = reconcile.stripeDesired();
  const existing = {
    product: await stripe.getProduct(desired.product.id),
    prices: await stripe.pricesByLookupKey(
      desired.prices.map((price) => price.lookup_key)
    ),
  };

  const plan = reconcile.planStripe(desired, existing);

  for (const ok of plan.ok)
    console.log("ok      " + ok.lookup_key + " is " + ok.id);

  if (!plan.actions.length) console.log("Nothing to change");

  for (const action of plan.actions) {
    console.log((apply ? "apply   " : "would   ") + summarise(action));
    if (!apply) continue;

    if (action.type === "create_product") {
      const product = await stripe.createProduct(action.params);
      console.log("        created product " + product.id);
    } else {
      const price = await stripe.createPrice(action.params);
      console.log("        created price " + price.id);
    }
  }

  if (argv.includes("--no-count")) return;

  console.log("\nSubscriptions that haven't ended, by price:");
  const groups = reconcile.countStripe(await stripe.subscriptions());

  if (!groups.length) console.log("  none");

  for (const group of groups) {
    console.log(
      "  " +
        group.price +
        (group.lookup_key ? " (" + group.lookup_key + ")" : "") +
        ": " +
        group.currency +
        " " +
        group.amount +
        " a " +
        group.interval +
        ", " +
        group.subscriptions +
        " subscriptions, " +
        group.sites +
        " sites " +
        JSON.stringify(group.statuses)
    );
  }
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
