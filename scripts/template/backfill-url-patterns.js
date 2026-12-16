// Gives every template view with a URL a field in its template's
// url_patterns hash, so the old exact-URL keys (template:<id>:url:<url>) can
// be retired (#3409).
//
// setView stores a view's URL patterns in the template's url_patterns hash,
// and its first URL in an exact-URL key. Views saved before it did have only
// the key, and resolveView still routes them through it, but only while they
// have no field in the hash. A read-only scan of production in December 2026
// found about half of views with a URL had no field, and about a quarter had
// no urlPatterns in their own hash either.
//
// For each such view this writes the field, with the patterns setView would
// store for it (viewPatterns in models/template/viewURLPatterns), and the
// view's own urlPatterns when it has none. Routing must not change, so before
// writing it checks every URL the template answers on that it can name: the
// URL of each old key, each view's URL and each new exact pattern. If any of
// them would resolve to another view, or a new pattern has parameters or
// wildcards (which would start matching URLs that nothing routed to that view
// before), the template is skipped and listed. Two views saved with the same
// URL are the usual cause.
//
// The old keys are not deleted. Keys that point at a view which no longer
// exists (about 3% on production) are listed, not deleted.
//
// Each template is written in one MULTI, with HSETNX so a field setView wrote
// meanwhile is kept, and its cacheID is bumped only when something changed.
// The blog's cacheID is left alone: no page changes, so the proxies keep their
// copies. Safe to stop and re-run: a view with a field is skipped.
//
// Pass --allow-routing-changes to backfill those templates too, once their
// changes are accepted: the old lookup is being removed, and a view with no
// field stops routing then. Their blog's cacheID is bumped, since pages change.
//
// Dry run by default. Pass --apply to write. It asks for no confirmation: run
// it with scripts/prod/run-script.js, which does. Pass a template ID (it
// contains a colon, e.g. SITE:blog or blog_123:mine) or a blog ID, handle or
// domain to check only that template or that blog's templates.
//
// Usage: node scripts/template/backfill-url-patterns.js [identifier] [--apply]
//   [--allow-routing-changes]

const { parse } = require("url");
const client = require("../../app/models/client");
const key = require("../../app/models/template/key");
const Blog = require("../../app/models/blog");
const cacheID = require("../../app/models/template/util/cacheID");
const isReadme = require("../../app/models/template/util/isReadme");
const urlNormalizer = require("../../app/helper/urlNormalizer");
const {
  EXACT,
  parseViewPatterns,
  resolveView,
  viewPatterns,
} = require("../../app/models/template/viewURLPatterns");
const getBlog = require("../get/blog");

const SCAN_COUNT = 1000;
const URL_KEY_SEPARATOR = ":url:";

function emptyTotals() {
  return {
    templates: 0,
    changed: 0,
    views: 0,
    backfilled: 0,
    conflicted: 0,
    unreadable: 0,
    urlKeys: 0,
    missingViewKeys: 0,
  };
}

// Escape SCAN glob characters in a template ID
function escapeGlob(text) {
  return text.replace(/[*?[\]\\]/g, "\\$&");
}

// Every old exact-URL key, as a Map of template ID to a Map of URL to view
// name. One SCAN of the keyspace, filtered to strings, never KEYS.
async function loadURLKeys(templateID) {
  const match = templateID
    ? "template:" + escapeGlob(templateID) + URL_KEY_SEPARATOR + "*"
    : "template:*" + URL_KEY_SEPARATOR + "*";

  const byTemplate = new Map();
  let scanned = 0;

  for await (const keys of client.scanIterator({
    MATCH: match,
    COUNT: SCAN_COUNT,
    TYPE: "string",
  })) {
    if (!keys.length) continue;

    const values = await client.mGet(keys);

    keys.forEach((urlKey, i) => {
      if (values[i] === null) return;

      // Template IDs contain colons (blog_123:mine) but never ":url:"
      const separator = urlKey.indexOf(URL_KEY_SEPARATOR, "template:".length);
      const id = urlKey.slice("template:".length, separator);
      const url = urlKey.slice(separator + URL_KEY_SEPARATOR.length);

      if (templateID && id !== templateID) return;

      if (!byTemplate.has(id)) byTemplate.set(id, new Map());
      byTemplate.get(id).set(url, values[i]);
    });

    scanned += keys.length;
    if (scanned % 20000 < keys.length)
      console.log(`Old URL keys found: ${scanned}`);
  }

  return byTemplate;
}

// The view a URL resolves to, the way getViewByURL resolves it
function route(patternStrings, entries, urlKeys, url) {
  const { pathname } = parse(url, true);
  const exactURL = urlNormalizer(url);
  const exactKeyView = (exactURL && urlKeys.get(exactURL)) || null;
  const matched = resolveView(entries, patternStrings, pathname, exactKeyView);
  return matched ? matched.viewName : null;
}

// Works out what to write for one template, without writing it. Returns
// { additions, viewUpdates, conflicts, missing }.
async function planTemplate(templateID, urlKeys) {
  const [names, patternStrings] = await Promise.all([
    client.sMembers(key.allViews(templateID)),
    client.hGetAll(key.urlPatterns(templateID)),
  ]);

  // Only the fields routing needs, not the view's source
  const fields = await Promise.all(
    names.map((name) =>
      client.hmGet(key.view(templateID, name), ["name", "url", "urlPatterns"])
    )
  );

  const plan = {
    views: names.length,
    additions: {},
    viewUpdates: {},
    conflicts: [],
    missing: [],
    unreadable: [],
  };

  const existing = new Set();
  const viewURLs = [];

  names.forEach((name, i) => {
    const [storedName, url, urlPatterns] = fields[i];

    // A name in all_views whose view hash is gone
    if (storedName === null && url === null && urlPatterns === null) return;

    existing.add(name);

    if (url) viewURLs.push(url);

    if (isReadme(name)) return;
    if (Object.prototype.hasOwnProperty.call(patternStrings, name)) return;
    if (!url && !urlPatterns) return;

    const view = { url: url || undefined };

    if (urlPatterns) {
      try {
        view.urlPatterns = JSON.parse(urlPatterns);
      } catch (err) {
        plan.unreadable.push(name);
        return;
      }

      if (!Array.isArray(view.urlPatterns)) {
        plan.unreadable.push(name);
        return;
      }
    }

    const patterns = viewPatterns(view);

    if (!patterns) return;

    plan.additions[name] = JSON.stringify(patterns);

    // Encoded as setView's serialize encodes an array
    if (!urlPatterns) plan.viewUpdates[name] = JSON.stringify(patterns);
  });

  for (const [url, name] of urlKeys) {
    if (!existing.has(name)) plan.missing.push(url + " -> " + name);
  }

  if (!Object.keys(plan.additions).length) return plan;

  const after = Object.assign({}, patternStrings, plan.additions);
  const entriesBefore = parseViewPatterns(patternStrings);
  const entriesAfter = parseViewPatterns(after);

  // A new pattern with parameters or wildcards would match URLs that never
  // reached its view before
  const added = parseViewPatterns(plan.additions);
  const testURLs = new Set(urlKeys.keys());

  viewURLs.forEach((url) => testURLs.add(url));

  for (const entry of added) {
    if (entry.kind === EXACT) {
      if (typeof entry.pattern === "string") testURLs.add(entry.pattern);
    } else {
      plan.conflicts.push(
        `${entry.viewName}: pattern ${entry.pattern} would match new URLs`
      );
    }
  }

  for (const url of testURLs) {
    if (!url) continue;

    const before = route(patternStrings, entriesBefore, urlKeys, url);
    const now = route(after, entriesAfter, urlKeys, url);

    if (before !== now)
      plan.conflicts.push(`${url} would route to ${now} instead of ${before}`);
  }

  return plan;
}

async function writeTemplate(templateID, plan, bumpBlog) {
  const multi = client.multi();

  for (const [name, patterns] of Object.entries(plan.additions)) {
    multi.hSetNX(key.urlPatterns(templateID), name, patterns);
  }

  for (const [name, patterns] of Object.entries(plan.viewUpdates)) {
    multi.hSetNX(key.view(templateID, name), "urlPatterns", patterns);
  }

  multi.hSet(key.metadata(templateID), "cacheID", cacheID.create());

  await multi.exec();

  if (bumpBlog)
    await cacheID.bumpBlogIfInstalled(templateID.split(":")[0], templateID);
}

async function processTemplate(templateID, urlKeysByTemplate, options, totals) {
  totals.templates++;

  const urlKeys = urlKeysByTemplate.get(templateID) || new Map();
  totals.urlKeys += urlKeys.size;

  const plan = await planTemplate(templateID, urlKeys);
  const count = Object.keys(plan.additions).length;

  totals.views += plan.views;
  totals.missingViewKeys += plan.missing.length;
  totals.unreadable += plan.unreadable.length;

  if (plan.missing.length)
    console.log(
      `${templateID}: old URL keys for missing views: ${plan.missing.join(", ")}`
    );

  if (plan.unreadable.length)
    console.log(
      `${templateID}: unreadable urlPatterns, skipped: ${plan.unreadable.join(", ")}`
    );

  if (plan.conflicts.length) {
    totals.conflicted++;

    if (!options.allowRoutingChanges) {
      console.log(
        `${templateID}: skipped, routing would change: ${plan.conflicts.join("; ")}`
      );
      return;
    }

    console.log(
      `${templateID}: routing will change: ${plan.conflicts.join("; ")}`
    );
  }

  if (!count) return;

  totals.changed++;
  totals.backfilled += count;

  if (!options.apply) {
    console.log(
      `${templateID}: would backfill ${count}: ${Object.keys(plan.additions).join(", ")}`
    );
    return;
  }

  await writeTemplate(templateID, plan, plan.conflicts.length > 0);
  console.log(`${templateID}: backfilled ${count}`);
}

// Template IDs contain a colon; blog IDs, handles and domains don't, and a
// URL has a slash
function isTemplateID(identifier) {
  return !!identifier && identifier.includes(":") && !identifier.includes("/");
}

// The template IDs to check: one template, one blog's, or every blog's and
// the bundled templates
async function templateIDs(identifier) {
  if (isTemplateID(identifier)) return [identifier];

  if (identifier) {
    const { blog } = await getBlog(identifier);
    if (!blog) throw new Error(`No blog: ${identifier}`);
    return client.sMembers(key.blogTemplates(blog.id));
  }

  const owners = ["SITE"].concat(await Blog.getAllIDs());
  const ids = [];

  for (const owner of owners) {
    for (const id of await client.sMembers(key.blogTemplates(owner))) {
      ids.push(id);
    }
  }

  return ids;
}

async function main(options = {}) {
  const totals = emptyTotals();
  const identifier = options.identifier;

  console.log(
    "Backfilling URL patterns" +
      (options.apply ? "" : ": dry run (pass --apply to write)")
  );

  const ids = await templateIDs(identifier);

  const singleTemplate = isTemplateID(identifier);
  const urlKeys = await loadURLKeys(singleTemplate ? identifier : null);

  for (const id of ids) {
    await processTemplate(id, urlKeys, options, totals);

    if (totals.templates % 500 === 0)
      console.log(`Templates checked: ${totals.templates} of ${ids.length}`);
  }

  console.log(
    `Templates seen: ${totals.templates}.`,
    `${options.apply ? "Changed" : "To change"}: ${totals.changed}.`,
    `Views seen: ${totals.views}.`,
    `Views ${options.apply ? "backfilled" : "to backfill"}: ${totals.backfilled}.`,
    `Templates skipped for routing conflicts: ${totals.conflicted}.`,
    `Unreadable views: ${totals.unreadable}.`,
    `Old URL keys: ${totals.urlKeys}, ${totals.missingViewKeys} for missing views.`
  );

  return totals;
}

module.exports = main;

if (require.main === module) {
  const args = process.argv.slice(2);

  main({
    apply: args.includes("--apply"),
    allowRoutingChanges: args.includes("--allow-routing-changes"),
    identifier: args.find((arg) => !arg.startsWith("--")),
  }).then(
    () => process.exit(0),
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
}
