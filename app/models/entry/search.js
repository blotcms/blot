const ensure = require("../../helper/ensure");
const client = require("../client");
const { sortEntries } = require("../../blog/sortOptions");
const metadataCaseInsensitive = require("../../helper/metadataCaseInsensitive");
const {
  decodeFolderPath,
} = require("../../blog/render/replaceFolderLinks/shared");
// A failed read is the same as no entries
const get = (blogID, entryIDs) =>
  require("./get")(blogID, entryIDs).catch(() => []);

const TIMEOUT = 8000;
const MAX_RESULTS = 25;
// The caller sorts the result, so we can't stop at the first MAX_RESULTS
// matches in Redis scan order — collect a wider pool (capped here and by the
// timeout) so the sorted first page is right. Beyond this it stays best-effort.
const MAX_COLLECT = 500;
const CHUNK_SIZE = 200;

// Build-time-baked folder links (see build/plugins/folderAssets) look like
// %%BLOT_CDN%%/<blogID>/folder/v-<hash>/photo.jpg, or
// %%BLOT_CDN%%/folder/v-<hash>/<blogID>/photo.jpg in posts built before
// #2695 (v-pending for an image that hasn't synced yet). Drop the token,
// version and blog ID so queries
// like "cdn" or "folder" don't match every post while filename searches
// still hit the remaining /photo.jpg. The path is
// percent-encoded (see encodeFolderPath, which also encodes quotes), so
// decode it - but not the ?query/#hash after it - for the same reason.
const BAKED_LINK_REGEX =
  /%%BLOT_CDN%%\/(?:folder\/v-(?:[a-f0-9]+|pending)\/[^/"'\s]+|[^/"'\s]+\/folder\/v-(?:[a-f0-9]+|pending))([^?#"'\s]*)/g;

function stripBakedPrefix(html) {
  return html.replace(BAKED_LINK_REGEX, (match, path) =>
    decodeFolderPath(path)
  );
}

function buildSearchText(entry) {
  return [
    entry.title,
    entry.permalink,
    entry.tags.join(" "),
    entry.path,
    stripBakedPrefix(entry.html),
    Object.values(entry.metadata).join(" "),
  ]
    .join(" ")
    .toLowerCase();
}

function isSearchable(entry) {
  const metadataByLowercaseKey = metadataCaseInsensitive(entry.metadata);

  if (entry.deleted || entry.draft) return false;
  if (
    entry.page &&
    (!metadataByLowercaseKey.search || isFalsy(metadataByLowercaseKey.search))
  )
    return false;
  if (metadataByLowercaseKey.search && isFalsy(metadataByLowercaseKey.search))
    return false;
  return true;
}

function isFalsy(value) {
  value = value.toString().toLowerCase().trim();
  return value === "false" || value === "no" || value === "0";
}

async function search(blogID, query, options = {}) {
  options = options || {};

  ensure(blogID, "string").and(query, "string");

  const terms = query
    .split(/\s+/)
    .map((term) => term.trim().toLowerCase())
    .filter(Boolean);

  if (!terms.length) {
    return [];
  }

  // Callers always order the result (blog/sortOptions.js normalises a missing
  // selection to newest-first date), so stopping at the first MAX_RESULTS
  // matches in Redis scan order could drop newer entries. Collect the wider
  // candidate pool (bounded by MAX_COLLECT and the timeout), then sort + cap.
  const startTime = Date.now();
  const timedOut = () => Date.now() - startTime > TIMEOUT;
  const results = [];

  const isMatch = (entry) => {
    if (!isSearchable(entry)) return false;
    const text = buildSearchText(entry);
    return terms.length === 1
      ? text.includes(terms[0])
      : terms.every((term) => text.includes(term));
  };

  const scanList = async (key) => {
    let cursor = "0";
    do {
      if (timedOut() || results.length >= MAX_COLLECT) return;

      const scanned = await client.zScan(key, cursor, { COUNT: CHUNK_SIZE });
      cursor = String(scanned.cursor);

      const ids = (scanned.members || []).map((member) => member.value);
      if (!ids.length) continue;

      for (const entry of await get(blogID, ids)) {
        if (isMatch(entry)) results.push(entry);
        if (results.length >= MAX_COLLECT || timedOut()) return;
      }
    } while (cursor !== "0");
  };

  // The 'entries' list (rather than 'all') skips deleted entries; the 'pages'
  // list picks up any pages opted into search via metadata.
  await scanList("blog:" + blogID + ":entries");
  await scanList("blog:" + blogID + ":pages");

  return sortEntries(results, options).slice(0, MAX_RESULTS);
}

module.exports = search;
