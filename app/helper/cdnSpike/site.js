// A site's CDN settings (#3259): the zone that serves it, the host readers
// use, and the storage zone that holds its pages. setup.js writes them when
// it makes a site's zone and removes them when it takes it down. gittest's
// first zone, set up by hand, comes from the environment instead.
const config = require("config");
const client = require("models/client");

const ENV = {
  blogID: process.env.BLOT_CDN_SPIKE_BLOG_ID || "",
  host: process.env.BLOT_CDN_SPIKE_HOST || "",
  zoneID: process.env.BLOT_CDN_SPIKE_ZONE_ID || "",
  storage: process.env.BLOT_CDN_SPIKE_STORAGE || "org-spike-storage",
};

const key = (blogID) => `blog:${blogID}:cdnSpike:site`;
// What a teardown still has to delete, kept until it has
const retiredKey = (blogID) => `blog:${blogID}:cdnSpike:retired`;

// { zoneID, host, storage }, or null for a site the CDN doesn't serve
async function get(blogID) {
  if (!config.bunny.secret || !blogID) return null;
  const site = await client.hGetAll(key(blogID));
  if (site && site.zoneID && site.host && site.storage)
    return { zoneID: site.zoneID, host: site.host, storage: site.storage };
  if (ENV.blogID && ENV.host && ENV.zoneID && blogID === ENV.blogID)
    return { zoneID: ENV.zoneID, host: ENV.host, storage: ENV.storage };
  return null;
}

// setup.js also keeps the IDs of what it made, for teardown
async function set(blogID, settings) {
  const { zoneID, host, storage } = settings;
  if (!zoneID || !host || !storage) throw new Error("incomplete CDN settings");
  const fields = {};
  for (const [name, value] of Object.entries(settings))
    if (value !== undefined && value !== null) fields[name] = String(value);
  fields.host = fields.host.toLowerCase();
  await client.hSet(key(blogID), fields);
}

// Everything set() stored, or null
async function stored(blogID) {
  const fields = await client.hGetAll(key(blogID));
  return fields && Object.keys(fields).length ? fields : null;
}

async function remove(blogID) {
  await client.del(key(blogID));
}

// Stops the site being served by its zone, keeping the record of what
// setup made until teardown has deleted it
async function retire(blogID) {
  await client.rename(key(blogID), retiredKey(blogID));
}

async function retired(blogID) {
  const fields = await client.hGetAll(retiredKey(blogID));
  return fields && Object.keys(fields).length ? fields : null;
}

async function forget(blogID) {
  await client.del(retiredKey(blogID));
}

module.exports = { get, set, stored, remove, retire, retired, forget, key };
