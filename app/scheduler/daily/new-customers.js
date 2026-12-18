const User = require("../../models/user");
const Blog = require("../../models/blog");

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

async function main() {
  const userIds = await User.getAllIds();
  const new_customers = [];
  const cutoff = Date.now() - ONE_DAY_MS;

  for (const userId of userIds) {
    try {
      const user = await User.getById(userId);

      if (!user) continue;

      if (!isNewCustomer(user, cutoff)) continue;

      const sites = [];

      if (Array.isArray(user.blogs)) {
        for (const blogId of user.blogs) {
          try {
            const blog = await Blog.get({ id: blogId });

            if (!blog || blog.isDisabled) continue;

            const extendedBlog = Blog.extend(blog);

            if (extendedBlog?.url) {
              sites.push({ url: extendedBlog.url });
            }
          } catch (err) {
            continue;
          }
        }
      }

      new_customers.push({
        email: user.email,
        sites,
      });
    } catch (err) {
      continue;
    }
  }

  return { new_customers };
}

// A customer is new when their account was made since the cutoff and has a
// subscription that started since then. A subscription alone is not enough: a
// customer who restarts gets a new one (a restarted PayPal subscription only
// starts once the old paid period ends, days later), and so does one who
// resubscribes with Stripe. Accounts are only made at sign-up, which takes
// payment, and accounts made before November 2025 have no created time at
// all, so they never count.
function isNewCustomer(user, cutoff) {
  const createdMs = toMs(user.created);

  if (!createdMs || createdMs < cutoff) return false;

  const stripeCreatedMs = toMs(user.subscription?.created);
  const paypalStartMs = toMs(user.paypal?.start_time);

  return Boolean(
    (stripeCreatedMs && stripeCreatedMs >= cutoff) ||
    (paypalStartMs && paypalStartMs >= cutoff)
  );
}

function toMs(timestamp) {
  if (!timestamp) return null;

  if (timestamp instanceof Date) return timestamp.getTime();

  if (typeof timestamp === "number") {
    if (!Number.isFinite(timestamp)) return null;

    return timestamp < 1e12 ? timestamp * 1000 : timestamp;
  }

  if (typeof timestamp === "string") {
    const parsed = Date.parse(timestamp);

    return Number.isNaN(parsed) ? null : parsed;
  }

  return null;
}

module.exports = main;
module.exports.isNewCustomer = isNewCustomer;
if (require.main === module) require("./cli")(main);
