const config = require("../../config");
const clfdate = require("../../helper/clfdate");
const database = require("./database");
const Graph = require("./util/graph");
const throttle = require("./util/throttle");

// Graph allows a driveItem subscription at most 42,300 minutes (29 days)
const SUBSCRIPTION_MINUTES = 42000;
const RENEW_WITHIN_MS = 3 * 24 * 60 * 60 * 1000;
const RESOURCE = "/me/drive/special/approot";
// How long to wait before asking again for an account Microsoft refused,
// in case it fixes the account (the poller covers it meanwhile)
const UNAVAILABLE_MS = 24 * 60 * 60 * 1000;

const log = (...args) =>
  console.log(clfdate(), "OneDrive subscriptions:", ...args);

// Where Graph posts notifications. In development they go through the relay
// (clients/webhooks.js), which forwards them to this machine.
function notificationUrl() {
  const host =
    config.environment === "development" && config.webhooks.relay_host
      ? config.webhooks.relay_host
      : config.host;
  return "https://" + host + "/clients/onedrive/webhook";
}

const expiry = (now = Date.now()) =>
  new Date(now + SUBSCRIPTION_MINUTES * 60 * 1000);

// The stored expiry may be milliseconds or an ISO date
function toMs(value) {
  const number = Number(value);
  if (Number.isFinite(number) && number > 0) return number;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Creates the account's subscription with the given site's token and records it
async function create(blogID, accountID) {
  const graph = await Graph(blogID);
  const expires = expiry();
  const created = await graph.request("POST", "/subscriptions", {
    body: {
      changeType: "updated",
      notificationUrl: notificationUrl(),
      resource: RESOURCE,
      expirationDateTime: expires.toISOString(),
      clientState: config.onedrive.webhook_secret,
    },
  });

  await database.setSubscription(accountID, {
    id: created.id,
    expires: created.expirationDateTime
      ? Date.parse(created.expirationDateTime)
      : expires.getTime(),
    blog: blogID,
  });
  log("Created subscription for account", accountID);
}

// create(), except that an account Microsoft has moved to its new storage,
// which refuses subscriptions on the app folder with a 503
// (OneDrive/onedrive-api-docs#1866), is marked and left to the poller, and
// asked again a day later. Resolves to whether there is a subscription now.
async function createOrMark(blogID, accountID) {
  try {
    await create(blogID, accountID);
    return true;
  } catch (err) {
    if (!throttle.isContentMigrated(err)) throw err;
    await database.dropSubscription(accountID);
    await database.setSubscriptionUnavailable(accountID, UNAVAILABLE_MS);
    log("Microsoft refused a subscription, polling instead", accountID);
    return false;
  }
}

// Whether the account has a subscription that hasn't expired
async function live(accountID) {
  const current = await database.getSubscription(accountID);
  return !!current && toMs(current.expires) > Date.now() + 60 * 1000;
}

// Makes sure the site's Microsoft account has a live subscription, unless
// Microsoft refused it one recently
async function ensure(blogID) {
  const account = await database.get(blogID);
  if (!account || !account.account_id) return;

  if (await live(account.account_id)) return;
  if (await database.subscriptionUnavailable(account.account_id)) return;

  await createOrMark(blogID, account.account_id);
}

// Renews one subscription, with the token of the site that holds it, or of
// another site on the account when that one has gone
async function renew(subscription) {
  const { accountID, id } = subscription;
  const blogs = await database.listBlogs(accountID);

  if (!blogs.length) {
    await database.dropSubscription(accountID);
    log("Dropped subscription of an account with no sites", accountID);
    return;
  }

  let blogID = subscription.blog;
  if (!blogs.includes(blogID)) blogID = blogs[0];

  const graph = await Graph(blogID);
  const expires = expiry();

  try {
    const renewed = await graph.request("PATCH", "/subscriptions/" + id, {
      body: { expirationDateTime: expires.toISOString() },
    });
    await database.setSubscription(accountID, {
      id,
      expires:
        renewed && renewed.expirationDateTime
          ? Date.parse(renewed.expirationDateTime)
          : expires.getTime(),
      blog: blogID,
    });
  } catch (err) {
    if (err.status !== 404 && !throttle.isContentMigrated(err)) throw err;
    // Graph forgot it (expired or deleted): start again
    await createOrMark(blogID, accountID);
  }
}

// Renews every subscription expiring soon. Never rejects: one account's
// failure doesn't stop the rest, and the next run tries again.
async function renewAll() {
  let subscriptions;
  try {
    subscriptions = await database.listSubscriptions();
  } catch (err) {
    console.error(clfdate(), "OneDrive: Failed to list subscriptions", err);
    return;
  }

  for (const subscription of subscriptions) {
    if (toMs(subscription.expires) - Date.now() > RENEW_WITHIN_MS) continue;

    try {
      await renew(subscription);
    } catch (err) {
      console.error(
        clfdate(),
        "OneDrive: Failed to renew subscription for account",
        subscription.accountID,
        err
      );
    }
  }
}

// Called after a site has left the account: deletes the subscription if no
// site is left on the account, otherwise hands renewal to one that is.
async function release(blogID, accountID) {
  const subscription = await database.getSubscription(accountID);
  if (!subscription) return;

  const blogs = (await database.listBlogs(accountID)).filter(
    (id) => id !== blogID
  );

  if (blogs.length) {
    if (subscription.blog === blogID) {
      await database.setSubscription(accountID, {
        id: subscription.id,
        expires: toMs(subscription.expires),
        blog: blogs[0],
      });
    }
    return;
  }

  // Best effort: the site's own token may already be gone, and Graph lets an
  // unused subscription lapse by itself
  try {
    const graph = await Graph(blogID);
    await graph.request("DELETE", "/subscriptions/" + subscription.id);
  } catch (err) {
    if (err.status !== 404) {
      log("Couldn't delete subscription, leaving it to expire", err.message);
    }
  }

  await database.dropSubscription(accountID);
}

module.exports = { ensure, live, renewAll, release };
module.exports.UNAVAILABLE_MS = UNAVAILABLE_MS;
module.exports.SUBSCRIPTION_MINUTES = SUBSCRIPTION_MINUTES;
module.exports.notificationUrl = notificationUrl;
