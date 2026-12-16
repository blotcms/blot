const User = require("../../app/models/user");
const Blog = require("../../app/models/blog");
const get = require("../get/user");
const each = require("../each/user");
const config = require("../../app/config");
const stripe = require("../../app/helper/stripe");
const getConfirmation = require("../util/getConfirmation");
const moment = require("moment");
const colors = require("../../app/helper/colors");

async function getUser(identifier) {
  const { user } = await get(identifier);
  return user;
}

async function main(user) {
  const message = [""];

  if (user.subscription && user.subscription.current_period_end) {
    const ed =
      user.subscription.current_period_end * 1000 > Date.now() ? "s " : "ed ";
    message.push(
      "User " +
        colors.yellow(user.email) +
        " " +
        colors.dim(user.uid) +
        " has an " +
        user.subscription.status +
        " " +
        user.subscription.plan.interval +
        "ly subscription which end" +
        ed +
        colors.underline(
          moment(user.subscription.current_period_end * 1000).fromNow()
        )
    );
  } else {
    message.push(
      "User " +
        colors.yellow(user.email) +
        " " +
        colors.dim(user.uid) +
        " does not have a subscription"
    );
  }

  const blogs = await Promise.all(
    (user.blogs || []).map(async function (blogID) {
      try {
        return await Blog.get({ id: blogID });
      } catch (err) {
        // The lookup error was ignored before, so the blog shows as missing
        return undefined;
      }
    })
  );

  blogs.forEach(function (blog) {
    if (!blog) {
      message.push(colors.red("Warning no blog with ID " + user.blogs));
      return;
    }

    message.push(
      "Blog " +
        colors.yellow(blog.title) +
        " " +
        colors.dim(blog.id) +
        " was updated " +
        colors.underline(moment(blog.cacheID).fromNow()) +
        " - https://" +
        blog.handle +
        "." +
        config.host +
        " " +
        blog.domain
    );
  });
  message.push(
    "Are you sure you want to disable " + colors.yellow(user.email) + "? (y/n)"
  );

  const ok = await getConfirmation(message.join("\n"));

  if (!ok) {
    console.log(colors.red("Did not disable " + user.email));
    return;
  }

  await User.disable(user);

  console.log(colors.green("Disabled " + user.email));
}

async function run() {
  if (process.argv[2]) {
    const user = await getUser(process.argv[2]);
    await main(user);
    process.exit();
  } else {
    console.log("Searching for users to disable");

    await each(async function (user) {
      if (user.isDisabled) return;

      // If the user doesn't have a Stripe subscription
      // they were probably an early user – don't disable
      if (
        !user.subscription ||
        !user.subscription.status ||
        !user.subscription.id
      ) {
        return;
      }

      // If the user's subscription period isn't over don't disable
      if (
        user.subscription &&
        user.subscription.current_period_end > Date.now() / 1000
      ) {
        return;
      }

      let subscription;

      try {
        subscription = await stripe.retrieveSubscription(
          user.subscription.customer,
          user.subscription.id
        );
      } catch (err) {
        // The subscription, or the customer with it, is gone from Stripe
        if (err.code === "resource_missing") {
          console.log("used to have a Stripe subscription but no longer does");
          return await main(user);
        }

        throw err;
      }

      if (
        subscription.current_period_end < Date.now() / 1000 &&
        subscription.status !== "active"
      ) {
        console.log("has an overdue stripe subscription");
        return await main(user);
      }
    });

    console.log("Search complete!");
    process.exit();
  }
}

run().then(
  function () {
    process.exit(0);
  },
  function (err) {
    console.error(err);
    process.exit(1);
  }
);
