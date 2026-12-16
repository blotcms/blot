const ensure = require("../../helper/ensure");
const client = require("../client");
const key = require("./key");
const get = require("./get");
const removalBilling = require("./removalBilling");

// Folder clients connected to someone's own cloud account. A transfer
// disconnects them, so the former owner can no longer write to the site's
// folder through it; the new owner connects their own. Git stays: a push
// checks the site's owner and the pusher's own token.
const CLOUD_CLIENTS = ["dropbox", "google-drive", "icloud", "onedrive"];

// Moves a site to another account: blog.owner, both accounts' lists of
// sites, its folder connection and Git access. The former owner's Stripe
// subscription is reduced as when a site is deleted. The new owner's bill is
// the caller's business: the dashboard's transfer flow charges for the site
// before calling this, and the script leaves it to the maintainer.
//
// The former owner is recorded (models/blog/removalBilling) before anything
// moves, then the site is given to the new owner, added to their list, and
// only then taken off the former owner's list. A transfer cut off by a
// deploy is finished by calling it again with the same arguments, or by the
// scheduler (scheduler/resume-blog-removal), which calls finish for a
// recorded site that has a new owner, then reduces the former owner's bill.
//
// Resolves to { from, to }, the former and new owner's uids.
async function transfer(blogID, toUid) {
  ensure(blogID, "string").and(toUid, "string");

  const User = require("../user");
  const blog = await get({ id: blogID });

  if (!blog) throw new Error("No blog with ID " + blogID);

  const to = await User.getById(toUid);

  if (!to) throw new Error("No user with ID " + toUid);

  let fromUid = blog.owner;

  if (fromUid !== toUid) {
    await disconnectCloudClient(blog);
    await removalBilling.record(blogID, fromUid);
    await client.hSet(key.info(blogID), "owner", toUid);
  } else {
    // Called again after the owner changed: finish what is left, if a
    // transfer to this account was cut off
    fromUid = await previousOwner(blogID, toUid);
    if (!fromUid) return { from: toUid, to: toUid };
  }

  await finish(blogID, fromUid);

  try {
    const decreaseSubscription = require("../../helper/decreaseSubscription");
    await decreaseSubscription(fromUid);
    await removalBilling.clear(blogID);
  } catch (err) {
    // The record stays for the scheduler to retry
    console.error("Blog.transfer: could not reduce the subscription", err);
  }

  return { from: fromUid, to: toUid };
}

// The steps after the site has its new owner: it goes on their list and
// comes off the former owner's, and the Git token moves. Each can be run
// again. The owner changes first, so a transfer cut off at any point has
// either moved nothing (the scheduler drops its record) or has its new
// owner, from which this finishes it.
async function finish(blogID, fromUid) {
  const User = require("../user");
  const blog = await get({ id: blogID });

  if (!blog || blog.owner === fromUid) return;

  const to = await User.getById(blog.owner);

  if (to && (to.blogs || []).indexOf(blogID) === -1)
    await User.set(blog.owner, { blogs: (to.blogs || []).concat(blogID) });

  await takeOff(fromUid, blogID);

  if (blog.client === "git") await moveGitAccess(fromUid, blog.owner);
}

// The former owner of a site that already belongs to uid, when a transfer
// recorded for it was cut off before it finished, or null
async function previousOwner(blogID, uid) {
  for (const entry of await removalBilling.pending()) {
    if (entry.blogID === blogID && entry.uid && entry.uid !== uid)
      return entry.uid;
  }
  return null;
}

async function disconnectCloudClient(blog) {
  if (CLOUD_CLIENTS.indexOf(blog.client) === -1) return;

  const clients = require("../../clients");

  if (!clients[blog.client]) return;

  // Unlike Blog.remove, a disconnect that fails stops the transfer: the
  // site must not move while the former owner's folder still writes to it
  await clients[blog.client].disconnect(blog.id);
}

async function takeOff(uid, blogID) {
  const User = require("../user");
  const user = await User.getById(uid);

  if (!user || !user.blogs) return;

  const changes = {};
  const blogs = user.blogs.filter((id) => id !== blogID);

  if (blogs.length !== user.blogs.length) changes.blogs = blogs;
  if (user.lastSession === blogID) changes.lastSession = "";

  if (Object.keys(changes).length) await User.set(uid, changes);
}

// The Git token is account-wide: the new owner gets one if they have none,
// and the former owner's goes with their last Git site
async function moveGitAccess(fromUid, toUid) {
  const database = require("../../clients/git/database");
  const flushTokenIfUnused =
    require("../../clients/git/disconnect").flushTokenIfUnused;

  await database.createToken(toUid);
  await flushTokenIfUnused(fromUid);
}

module.exports = transfer;
module.exports.finish = finish;
