// Deletes the old exact-URL keys of template views (template:<id>:url:<url>),
// which routing no longer reads or writes now that every view has a field in
// its template's url_patterns hash (#3409).
//
// One SCAN of the keyspace, never KEYS. A key is deleted only if it is a
// string and the part between "template:" and ":url:" is a template ID, an
// owner and a slug joined by one colon (SITE:blog, blog_123:mine), so no
// other key family can match: a view key whose name contains ":url:" has
// ":view:" in that part and is a hash. Anything else that matches the pattern
// is skipped and counted. Safe to stop and re-run.
//
// Dry run by default, printing the count. Pass --apply to delete. It asks for
// no confirmation: run it with scripts/prod/run-script.js, which does.
//
// Usage: node scripts/template/delete-url-keys.js [--apply]

const client = require("../../app/models/client");

const SCAN_COUNT = 1000;
const PREFIX = "template:";
const SEPARATOR = ":url:";
const TEMPLATE_ID = /^[^:]+:[^:]+$/;

// Escape SCAN glob characters in a template ID
function escapeGlob(text) {
  return text.replace(/[*?[\]\\]/g, "\\$&");
}

function templateIDOf(urlKey) {
  const separator = urlKey.indexOf(SEPARATOR, PREFIX.length);
  if (!urlKey.startsWith(PREFIX) || separator === -1) return null;
  const id = urlKey.slice(PREFIX.length, separator);
  return TEMPLATE_ID.test(id) ? id : null;
}

// options.templateID limits the scan to one template's keys
async function main({ apply = false, templateID } = {}) {
  const match = templateID
    ? PREFIX + escapeGlob(templateID) + SEPARATOR + "*"
    : PREFIX + "*" + SEPARATOR + "*";

  const totals = { matched: 0, deleted: 0, skipped: 0 };

  for await (const keys of client.scanIterator({
    MATCH: match,
    COUNT: SCAN_COUNT,
  })) {
    if (!keys.length) continue;

    totals.matched += keys.length;

    const types = await Promise.all(keys.map((urlKey) => client.type(urlKey)));
    const doomed = keys.filter(
      (urlKey, i) => types[i] === "string" && templateIDOf(urlKey) !== null
    );

    totals.skipped += keys.length - doomed.length;

    if (!doomed.length) continue;

    if (apply) totals.deleted += await client.unlink(doomed);
    else totals.deleted += doomed.length;

    if (totals.matched % 20000 < keys.length)
      console.log(`Keys matched so far: ${totals.matched}`);
  }

  console.log(
    `Keys matched: ${totals.matched}.`,
    `${apply ? "Deleted" : "To delete"}: ${totals.deleted}.`,
    `Skipped (not a string or not a template ID): ${totals.skipped}.`
  );

  if (!apply) console.log("Dry run. Pass --apply to delete.");

  return totals;
}

module.exports = main;

if (require.main === module) {
  main({ apply: process.argv.slice(2).includes("--apply") }).then(
    () => process.exit(0),
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
}
