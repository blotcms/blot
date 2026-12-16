// Marks images for zoom in posts built before every post was marked
// (#3351). Image zoom used to be a blog setting, and only blogs with it on
// had their images marked data-action="zoom" when a post was built. Now every
// post is marked (build/plugins/zoom), and each template decides whether to
// load the zoom script, so a template that turns zoom on must find the older
// posts marked too.
//
// Adds the attribute and changes nothing else: the stored HTML is edited as
// text, one ` data-action="zoom"` inserted into each <img> tag the build would
// mark, so the rest of the post stays byte for byte as it was. Which images
// those are is decided by the zoom plugin's own rule (zoomable). A field
// whose <img tags can't be matched one to one with the parsed images (one in
// a comment or a script, say) is left as it is and counted.
//
// The mark does nothing until a template loads the zoom script, so this
// purges no caches: a template that turns zoom on purges its blog then.
//
// Safe to stop and re-run: a marked image is skipped. Takes no lock. Each
// write is a compare-and-set against the exact value it read, so an entry a
// build saved in between is left alone (that build marked it already). The
// TTL of a deleted entry is kept.
//
// Dry run by default. Pass --apply to write.
// Usage: node scripts/entry/mark-zoom-images.js [blog-identifier] [--apply]

const cheerio = require("cheerio");
const client = require("../../app/models/client");
const codec = require("../../app/models/entry/codec");
const { zoomable } = require("../../app/build/plugins/zoom");
const getBlog = require("../get/blog");

// Replace the entry only if it is still exactly what was read
const SET_IF_UNCHANGED = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
  return 1
end
return 0
`;

// Keys per SCAN reply, and entries read per MGET: entries can be megabytes
const SCAN_COUNT = 1000;
const READ_BATCH = 20;

// blog:<id>:entry:<path>, not blog:<id>:tags:entry:<path> (sets)
const ENTRY_KEY = /^blog:[^:]+:entry:/;

// The entry's fields that hold its HTML (models/entry/codec)
const HTML_FIELDS = ["html", "body", "teaser", "teaserBody"];

const IMG_TAG = /<img\b/gi;
const HAS_IMG = /<img\b/i;
const MARK = ' data-action="zoom"';

// The HTML with its zoomable images marked, the same HTML if there are none
// to mark, or null if its <img tags can't be matched to the parsed images
function markImages(html) {
  if (typeof html !== "string" || !HAS_IMG.test(html)) return html;

  const $ = cheerio.load(html, { decodeEntities: false }, false);
  const images = $("img").toArray();
  const tags = [...html.matchAll(IMG_TAG)].map((match) => match.index);

  if (images.length !== tags.length) return null;

  let marked = html;

  // From the end, so the earlier positions stay where they were
  for (let i = images.length - 1; i >= 0; i--) {
    if ($(images[i]).attr("data-action") !== undefined) continue;
    if (!zoomable($, images[i])) continue;

    const at = tags[i] + "<img".length;
    marked = marked.slice(0, at) + MARK + marked.slice(at);
  }

  return marked;
}

async function pattern(identifier) {
  if (!identifier) return "blog:*:entry:*";

  const { blog } = await getBlog(identifier);

  if (!blog) throw new Error("No blog: " + identifier);

  return "blog:" + blog.id + ":entry:*";
}

// Resolves to the totals of a run over every entry, or one blog's
async function run({ apply = false, identifier } = {}) {
  const totals = {
    entries: 0,
    marked: 0,
    written: 0,
    changed: 0,
    unmatched: 0,
    unreadable: 0,
  };

  // The value to store instead, or null if the stored one is already right
  function replacementFor(key, value) {
    let entry;

    try {
      entry = codec.decode(value);
    } catch (err) {
      totals.unreadable++;
      console.error("Unreadable entry, left as it is:", key);
      return null;
    }

    if (entry.deleted) return null;

    const updated = { ...entry };
    let changed = false;

    for (const field of HTML_FIELDS) {
      const marked = markImages(entry[field]);

      if (marked === null) {
        totals.unmatched++;
        console.log("Images not matched, left as they are:", key, field);
        continue;
      }

      if (marked !== entry[field]) {
        updated[field] = marked;
        changed = true;
      }
    }

    if (!changed) return null;

    return codec.encode(updated);
  }

  async function markBatch(keys) {
    const values = await client.mGet(keys);

    for (let i = 0; i < keys.length; i++) {
      const value = values[i];

      // Deleted (expired) since the scan
      if (!value) continue;

      const replacement = replacementFor(keys[i], value);

      if (replacement === null) continue;

      totals.marked++;

      if (!apply) continue;

      const written = await client.eval(SET_IF_UNCHANGED, {
        keys: [keys[i]],
        arguments: [value, replacement],
      });

      if (written) totals.written++;
      else totals.changed++;
    }
  }

  function report() {
    console.log(
      `Entries: ${totals.entries}.`,
      `To mark: ${totals.marked}.`,
      apply ? `Written: ${totals.written}.` : "",
      totals.changed ? `Changed underneath: ${totals.changed}.` : "",
      totals.unmatched ? `Fields not matched: ${totals.unmatched}.` : "",
      totals.unreadable ? `Unreadable: ${totals.unreadable}.` : ""
    );
  }

  console.log(
    "Marking images for zoom" +
      (apply ? "" : ": dry run (pass --apply to write)")
  );

  let scanned = 0;

  for await (const keys of client.scanIterator({
    MATCH: await pattern(identifier),
    COUNT: SCAN_COUNT,
    TYPE: "string",
  })) {
    const entryKeys = keys.filter((key) => ENTRY_KEY.test(key));

    totals.entries += entryKeys.length;

    for (let i = 0; i < entryKeys.length; i += READ_BATCH) {
      await markBatch(entryKeys.slice(i, i + READ_BATCH));
      // Let the heap reclaim the batch's values before the next is read
      await new Promise(setImmediate);
    }

    scanned += keys.length;
    if (scanned % 100000 < keys.length) report();
  }

  report();

  return totals;
}

module.exports = run;
module.exports.markImages = markImages;

if (require.main === module) {
  const args = process.argv.slice(2);

  run({
    apply: args.includes("--apply"),
    identifier: args.find((arg) => !arg.startsWith("--")),
  }).then(
    (totals) => process.exit(totals.unreadable ? 1 : 0),
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
}
