// Moves a site to another account (models/blog/transfer): its owner, both
// accounts' lists of sites, its Git access, and a Dropbox, Google Drive or
// iCloud connection, which is disconnected. The former owner's Stripe
// subscription is reduced as when a site is deleted. The new owner is not
// charged: adjust their bill if they now have more sites than they pay for.
//
// node scripts/user/change-ownership-of-blog.js <site> <new owner>
//
// Safe to run again with the same arguments: it finishes a transfer that was
// cut off.

const Blog = require("../../app/models/blog");
const User = require("../../app/models/user");

const getUser = require("../get/user");
const getBlog = require("../get/blog");

const blogIdentifier = process.argv[2];
const userIdentifier = process.argv[3];

async function main() {
  if (!blogIdentifier || !userIdentifier)
    throw new Error(
      "Usage: change-ownership-of-blog.js <site> <user to move it to>"
    );

  const { blog } = await getBlog(blogIdentifier);
  if (!blog) throw new Error("No blog with identifier " + blogIdentifier);

  const { user: newOwner } = await getUser(userIdentifier);
  if (!newOwner) throw new Error("No user with identifier " + userIdentifier);

  const result = await Blog.transfer(blog.id, newOwner.uid);

  if (result.from === result.to) {
    console.log(blog.id, "already belongs to", newOwner.email);
    return;
  }

  const from = await User.getById(result.from);
  const to = await User.getById(result.to);

  console.log("Moved", blog.id, "from", from && from.email, "to", to.email);

  if (blog.client && blog.client !== "git")
    console.log(
      "Its",
      blog.client,
      "folder was disconnected, and posts from files Blot could not download went with it."
    );

  const subscription = to.subscription || {};
  const paypal = to.paypal || {};
  const paidFor = subscription.status
    ? parseInt(subscription.quantity, 10) || 0
    : parseInt(paypal.quantity, 10) || 0;

  if (paidFor < to.blogs.length)
    console.log(
      "Warning:",
      to.email,
      "pays for",
      paidFor,
      "sites and now has",
      to.blogs.length + ". Adjust their bill."
    );
}

main().then(
  function () {
    process.exit(0);
  },
  function (err) {
    console.error(err);
    process.exit(1);
  }
);
