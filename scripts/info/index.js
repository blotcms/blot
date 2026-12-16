// I want to be able to get info about:

// Entry:
// - URL to entry, see its source file

// Blog:
// - URL to blog, see its owner, URL and access the dashboard
// - blog ID, see its owner, URL and access the dashboard

// User:
// - user ID, see its blogs, subscription info
// - email, see its blogs, subscription info

const User = require("../../app/models/user");
const getEntry = require("../get/entry");
const getBlog = require("../get/blog");
const config = require("../../app/config");
const colors = require("../../app/helper/colors");
const access = require("../blog/access");
const identifier = process.argv[2];
const moment = require("moment");
const prettyPrice = require("../../app/helper/prettyPrice");
const plans = require("../../app/models/plans");

if (!identifier) throw "Please pass an identifier for a user, blog or entry.";

// Lookup errors have always counted as "no match" here, so they are ignored
async function ignoreErrors(lookup) {
  try {
    return await lookup();
  } catch (err) {
    return undefined;
  }
}

// Resolves { user, blog, entry }, all undefined when nothing matched
async function lookupEntry(identifier) {
  try {
    return await getEntry(identifier);
  } catch (err) {
    return { user: undefined, blog: undefined, entry: undefined };
  }
}

// Resolves { user, blog }, both undefined when nothing matched
async function lookupBlog(identifier) {
  try {
    const { user, blog } = await getBlog(identifier);
    return { user, blog };
  } catch (err) {
    return { user: undefined, blog: undefined };
  }
}

async function main() {
  // Parse a URL to an entry
  const byEntry = await lookupEntry(identifier);
  if (byEntry.entry) {
    return showEntry(byEntry.entry, byEntry.blog, byEntry.user);
  }

  // Parse a URL to a blog
  const byBlog = await lookupBlog(identifier);
  if (byBlog.blog) {
    return showBlog(byBlog.blog, byBlog.user);
  }

  const userByID = await ignoreErrors(() => User.getById(identifier));
  if (userByID) return showUser(userByID);

  const userByEmail = await ignoreErrors(() => User.getByEmail(identifier));
  if (userByEmail) return showUser(userByEmail);

  throw new Error(
    'Could not find a matching entry, blog or user for "' + identifier + '"'
  );
}

main().then(
  () => {
    console.log("Done!");
    process.exit();
  },
  (err) => {
    console.error(err);
    process.exit(1);
  }
);

function showEntry(entry, blog, user) {
  const origin =
    "http" +
    (config.environment === "development" ? "" : "s") +
    "://" +
    blog.handle +
    "." +
    config.host;

  console.log();
  console.log(colors.dim("Found entry " + entry.id));
  console.log("- URL:", colors.green(origin + entry.url));
  console.log("- Source:", colors.yellow(origin + entry.path));
  console.log("- Full:", origin + entry.url + "?json=true");

  return showBlog(blog, user);
}

function showBlog(blog, user) {
  const origin =
    "http" +
    (config.environment === "development" ? "" : "s") +
    "://" +
    blog.handle +
    "." +
    config.host;
  console.log();
  console.log(colors.dim("Found " + blog.id + " client=" + blog.client));
  console.log("Site:", colors.green(origin));
  return showUser(user);
}

async function showUser(user) {
  console.log();
  console.log(colors.dim("Found " + user.uid));
  console.log("Email: " + user.email);

  let subscriptionMessage;

  if (user.subscription.status) {
    subscriptionMessage = user.subscription.status + ", ";
  }

  const plan = user.subscription && plans.fromSubscription(user.subscription);

  if (plan) {
    subscriptionMessage =
      subscriptionMessage +
      user.subscription.quantity +
      " x " +
      prettyPrice(plan.amount, plan.currency) +
      "/" +
      plan.interval;
  }

  if (user.subscription.status) {
    const end = moment
      .utc(user.subscription.current_period_end * 1000)
      .format("LL");

    if (user.subscription.status !== "active") {
      subscriptionMessage = subscriptionMessage + ", ends " + end;
    } else {
      subscriptionMessage = subscriptionMessage + ", renewing " + end;
    }
  } else {
    subscriptionMessage = "no subscription";
  }

  console.log("Subscription: " + subscriptionMessage);
  console.log("Blogs: " + user.blogs);
  // An error from access was never checked here, so the url is just undefined
  const url = await ignoreErrors(() => access(user.uid));
  console.log("Dashboard:", colors.yellow(url));
  console.log();
}
