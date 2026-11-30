// What a link's card showed, per blog and link, in Redis with an expiry, so
// a rebuild doesn't fetch the page again. Under blog:<id>: so the blog's
// removal deletes it (models/blog/remove.js).
const crypto = require("crypto");
const client = require("models/client");

function key(blogID, href) {
  const hash = crypto.createHash("sha1").update(href).digest("hex");
  return "blog:" + blogID + ":link-cards:" + hash;
}

async function read(blogID, href) {
  try {
    const value = await client.get(key(blogID, href));
    return value ? JSON.parse(value) : null;
  } catch (err) {
    return null;
  }
}

async function write(blogID, href, record, ttl) {
  try {
    await client.set(key(blogID, href), JSON.stringify(record), { EX: ttl });
  } catch (err) {
    // The card is still shown; the next build fetches the page again
  }
}

module.exports = { key, read, write };
