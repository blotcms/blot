const client = require("../client");
const ensure = require("../../helper/ensure");
const pathNormalize = require("../../helper/pathNormalizer");
const key = require("./key");

// What each entry had on the site a restore came from (app/export's
// entries.json), so the first build of each file here keeps it. An entry
// with no date in its metadata or path is dated by its created time, and its
// guid is what feed readers and comment services know it by: without these
// the restore would date every such post to the day of the restore.
//
// The url is the one the entry had, which its first build here claims before
// any other, so two posts whose addresses collide (/hello, /hello-2) don't
// swap them by being built in a different order.
//
// A hint is used only for a path with no stored entry, so it never changes
// an entry which already exists. They expire with the hash, long after any
// restore has finished.

const TTL_SECONDS = 30 * 24 * 60 * 60;

// How many hints are written per command
const BATCH = 500;

function valid(hint) {
  return (
    hint &&
    typeof hint === "object" &&
    typeof hint.guid === "string" &&
    hint.guid.length > 0 &&
    typeof hint.created === "number" &&
    Number.isFinite(hint.created)
  );
}

// Stores hints, { <path>: { guid, created, updated, contentHash, url } }. Hints
// without a guid and a numeric created are left out. Resolves to how many
// were stored.
async function set(blogID, hints) {
  ensure(blogID, "string").and(hints, "object");

  const hashKey = key.restoreHints(blogID);
  const fields = [];

  for (const path in hints) {
    const hint = hints[path];

    if (typeof path !== "string" || !pathNormalize(path) || !valid(hint))
      continue;

    const value = { guid: hint.guid, created: hint.created };

    if (typeof hint.updated === "number" && Number.isFinite(hint.updated))
      value.updated = hint.updated;

    if (typeof hint.contentHash === "string" && hint.contentHash)
      value.contentHash = hint.contentHash;

    if (typeof hint.url === "string" && hint.url.startsWith("/"))
      value.url = hint.url;

    fields.push([pathNormalize(path), JSON.stringify(value)]);
  }

  for (let i = 0; i < fields.length; i += BATCH) {
    const multi = client.multi();
    multi.hSet(hashKey, Object.fromEntries(fields.slice(i, i + BATCH)));
    multi.expire(hashKey, TTL_SECONDS);
    await multi.exec();
  }

  return fields.length;
}

// Resolves to the hint for a path, or undefined
async function get(blogID, path) {
  ensure(blogID, "string").and(path, "string");

  const value = await client.hGet(
    key.restoreHints(blogID),
    pathNormalize(path)
  );

  if (!value) return;

  try {
    const hint = JSON.parse(value);
    return valid(hint) ? hint : undefined;
  } catch (err) {
    return;
  }
}

async function drop(blogID) {
  ensure(blogID, "string");
  await client.del(key.restoreHints(blogID));
}

module.exports = { set, get, drop, TTL_SECONDS };
