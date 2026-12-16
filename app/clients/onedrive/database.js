const redis = require("../../models/client");
const Blog = require("../../models/blog");

const FIELDS = {
  account_id: "string",
  email: "string",
  name: "string",
  refresh_token: "string",
  access_token: "string",
  access_token_expires: "number",
  approot_id: "string",
  folder_id: "string",
  folder: "string",
  folder_url: "string",
  delta_link: "string",
  transfer_pending: "boolean",
  error_code: "number",
  error_source: "string",
  error_since: "number",
  last_sync: "number",
};

function defaultFor(type) {
  if (type === "number") return 0;
  if (type === "boolean") return false;
  return "";
}

function accountKey(blogID) {
  return "blog:" + blogID + ":onedrive:account";
}

function itemsKey(blogID) {
  return "blog:" + blogID + ":onedrive:items";
}

function blogsKey(accountID) {
  return "clients:onedrive:account:" + accountID + ":blogs";
}

function subscriptionKey(accountID) {
  return "clients:onedrive:account:" + accountID + ":subscription";
}

function subscriptionOwnerKey(subscriptionID) {
  return "clients:onedrive:subscription:" + subscriptionID;
}

// Set while Microsoft refuses the account a subscription, until it is tried
// again
function subscriptionUnavailableKey(accountID) {
  return "clients:onedrive:account:" + accountID + ":subscription-unavailable";
}

// Every site using the OneDrive client, for the poller
const BLOGS_KEY = "clients:onedrive:blogs";

// Account IDs that have a subscription, so renewal needn't scan Redis
const SUBSCRIBED_KEY = "clients:onedrive:subscriptions";

function typed(row) {
  const account = {};

  for (const field in FIELDS) {
    const type = FIELDS[field];
    const value = row[field];

    if (value === undefined || value === null) {
      account[field] = defaultFor(type);
    } else if (type === "number") {
      const n = parseInt(value, 10);
      account[field] = isFinite(n) ? n : 0;
    } else if (type === "boolean") {
      account[field] = value === "true";
    } else {
      account[field] = value;
    }
  }

  return account;
}

async function get(blogID) {
  const row = await redis.hGetAll(accountKey(blogID));

  if (!row || !Object.keys(row).length) return null;

  return typed(row);
}

// Writes only the fields in changes, so a writer outside the folder lock (the
// subscription job refreshing a token, a persisted error) can't put back a
// stale delta_link, transfer_pending or refresh_token it read earlier.
async function set(blogID, changes) {
  const written = {};

  for (const field in changes) {
    if (!FIELDS[field]) throw new Error("Unknown OneDrive field: " + field);

    const type = FIELDS[field];
    const value = changes[field];

    if (typeof value !== type) {
      throw new Error("OneDrive field " + field + " should be a " + type);
    }

    written[field] = String(value);
  }

  // A successful sync clears the error that came before it
  if (changes.error_code === 0) {
    written.error_source = "";
    written.error_since = "0";
  }

  if (!Object.keys(written).length) return;

  const multi = redis.multi();

  if (changes.account_id) {
    const previous = await redis.hGet(accountKey(blogID), "account_id");

    // The site signed in with another Microsoft account
    if (previous && previous !== changes.account_id) {
      multi.sRem(blogsKey(previous), blogID);
    }

    multi.sAdd(blogsKey(changes.account_id), blogID);
    multi.sAdd(BLOGS_KEY, blogID);
  }

  multi.hSet(accountKey(blogID), written);

  await multi.exec();
}

// Keeps error_since if the same error repeats
async function setError(blogID, classification) {
  if (!classification || !classification.persist) return;

  const account = await get(blogID);
  if (!account) return;

  const status = classification.status || 0;
  const source = classification.source || "";
  const same = account.error_code === status && account.error_source === source;

  await set(blogID, {
    error_code: status,
    error_source: source,
    error_since: same && account.error_since ? account.error_since : Date.now(),
  });
}

async function drop(blogID) {
  const account = await get(blogID);
  const multi = redis.multi();

  if (account && account.account_id) {
    multi.sRem(blogsKey(account.account_id), blogID);
  }
  multi.sRem(BLOGS_KEY, blogID);

  // The row holds the refresh and access tokens
  multi.del(accountKey(blogID));
  multi.del(itemsKey(blogID));

  await multi.exec();
}

// IDs of the sites on this Microsoft account that use the OneDrive client
async function listBlogs(accountID) {
  const ids = await redis.sMembers(blogsKey(accountID));
  const blogs = [];

  await Promise.all(
    ids.map(async function (id) {
      let blog;

      try {
        blog = await Blog.get({ id });
      } catch (e) {
        return;
      }

      if (blog && blog.client === "onedrive") blogs.push(id);
    })
  );

  return blogs;
}

async function getSubscription(accountID) {
  const row = await redis.hGetAll(subscriptionKey(accountID));

  if (!row || !row.id) return null;

  return {
    id: row.id,
    expires: parseInt(row.expires, 10) || 0,
    blog: row.blog || "",
  };
}

async function setSubscription(accountID, { id, expires, blog }) {
  const previous = await redis.hGet(subscriptionKey(accountID), "id");
  const multi = redis.multi();

  if (previous && previous !== id) multi.del(subscriptionOwnerKey(previous));

  multi.hSet(subscriptionKey(accountID), {
    id: String(id),
    expires: String(expires),
    blog: String(blog),
  });
  multi.set(subscriptionOwnerKey(id), accountID);
  multi.sAdd(SUBSCRIBED_KEY, accountID);

  await multi.exec();
}

async function dropSubscription(accountID) {
  const previous = await redis.hGet(subscriptionKey(accountID), "id");
  const multi = redis.multi();

  if (previous) multi.del(subscriptionOwnerKey(previous));
  multi.del(subscriptionKey(accountID));
  multi.sRem(SUBSCRIBED_KEY, accountID);

  await multi.exec();
}

async function accountForSubscription(subscriptionID) {
  return (await redis.get(subscriptionOwnerKey(subscriptionID))) || null;
}

// Marks the account as refused a subscription for ms, after which ensure()
// tries again
async function setSubscriptionUnavailable(accountID, ms) {
  await redis.set(subscriptionUnavailableKey(accountID), String(Date.now()), {
    PX: ms,
  });
}

async function subscriptionUnavailable(accountID) {
  return (await redis.exists(subscriptionUnavailableKey(accountID))) === 1;
}

// Adds a site to the poller's list. database.set does it when a site signs
// in; this is for sites connected before the list existed.
async function addBlog(blogID) {
  await redis.sAdd(BLOGS_KEY, blogID);
}

async function removeBlog(blogID) {
  await redis.sRem(BLOGS_KEY, blogID);
}

async function listAllBlogs() {
  return redis.sMembers(BLOGS_KEY);
}

async function listSubscriptions() {
  const accountIDs = await redis.sMembers(SUBSCRIBED_KEY);
  const subscriptions = [];

  for (const accountID of accountIDs) {
    const subscription = await getSubscription(accountID);
    if (subscription) subscriptions.push({ accountID, ...subscription });
  }

  return subscriptions;
}

module.exports = {
  get,
  set,
  setError,
  drop,
  listBlogs,
  getSubscription,
  setSubscription,
  dropSubscription,
  accountForSubscription,
  listSubscriptions,
  setSubscriptionUnavailable,
  subscriptionUnavailable,
  addBlog,
  removeBlog,
  listAllBlogs,
};
