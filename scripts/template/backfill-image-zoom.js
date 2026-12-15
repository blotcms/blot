// Gives blogs' copies of bundled templates their image zoom switch (#3351).
//
// Bundled templates now declare image_zoom, which their settings page shows
// as a "Zoom images" switch, and a blog's new copy starts from the blog's old
// Zoomer setting (models/template/clone.js). Copies made before that have no
// image_zoom, so they follow the blog's setting with no switch to show. This
// writes the blog's setting into each such copy, so the switch appears and
// the site looks exactly as it did.
//
// Only copies stored in Redis: a template in the blog's folder (localEditing)
// is the customer's file, and keeps following the blog's setting. Copies of
// bundled templates that don't declare image_zoom (Keynote, Gallery, Album)
// and templates not copied from a bundled one are left alone too.
//
// The value written is the one the template already resolves to, so pages
// don't change: no manifest rebuild. The blog's cacheID is still bumped when
// the copy is its installed template (setMetadata), so writes are spaced out.
//
// Safe to stop and re-run: a copy that has image_zoom is skipped.
//
// Dry run by default. Pass --apply to write.
// Usage: node scripts/template/backfill-image-zoom.js [--apply]

const eachTemplate = require("../each/template");
const Template = require("models/template");

// Between writes, so purges and re-renders don't all land at once
const PAUSE_MS = 50;

const apply = process.argv.includes("--apply");

const totals = {
  seen: 0,
  folder: 0,
  notBundled: 0,
  noSwitch: 0,
  hasValue: 0,
  toWrite: 0,
  on: 0,
  written: 0,
  failed: 0,
};

// Which bundled templates declare image_zoom, by ID (SITE:blog)
const declares = new Map();

async function bundledDeclares(id) {
  if (!declares.has(id)) {
    let metadata = null;

    try {
      metadata = await Template.getMetadata(id);
    } catch (err) {
      // A bundled template that no longer exists
    }

    declares.set(
      id,
      !!metadata &&
        !!metadata.locals &&
        typeof metadata.locals.image_zoom === "boolean"
    );
  }

  return declares.get(id);
}

// The image_zoom to write into the template, or undefined to leave it alone
async function valueFor(blog, template) {
  if (template.localEditing) {
    totals.folder++;
    return;
  }

  const source = template.cloneFrom;

  if (typeof source !== "string" || !source.startsWith("SITE:")) {
    totals.notBundled++;
    return;
  }

  if (!(await bundledDeclares(source))) {
    totals.noSwitch++;
    return;
  }

  const locals = template.locals || {};

  if (typeof locals.image_zoom === "boolean") {
    totals.hasValue++;
    return;
  }

  const zoom = blog.plugins && blog.plugins.zoom;

  return !!(zoom && zoom.enabled);
}

async function processTemplate(blog, listed) {
  totals.seen++;

  // The list can be out of date by the time a slow run reaches it
  const template = await Template.getMetadata(listed.id);

  if (!template) return;

  const value = await valueFor(blog, template);

  if (value === undefined) return;

  totals.toWrite++;
  if (value) totals.on++;

  if (!apply) {
    console.log(`Would set image_zoom: ${value} on ${template.id}`);
    return;
  }

  try {
    await Template.setMetadata(
      template.id,
      { locals: { ...template.locals, image_zoom: value } },
      { skipManifest: true }
    );
    totals.written++;
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  } catch (err) {
    totals.failed++;
    console.error(`Error setting image_zoom on ${template.id}:`, err);
  }
}

async function main() {
  console.log(
    "Backfilling image_zoom" +
      (apply ? "" : ": dry run (pass --apply to write)")
  );

  await eachTemplate((user, blog, template) => processTemplate(blog, template));

  console.log(
    `Templates seen: ${totals.seen}.`,
    `In folders: ${totals.folder}.`,
    `Not copied from a bundled template: ${totals.notBundled}.`,
    `Copies of templates without the switch: ${totals.noSwitch}.`,
    `Already set: ${totals.hasValue}.`,
    `To set: ${totals.toWrite} (${totals.on} on).`,
    apply ? `Written: ${totals.written}. Failed: ${totals.failed}.` : ""
  );

  return totals;
}

module.exports = main;

if (require.main === module) {
  main()
    .then(() => process.exit(totals.failed ? 1 : 0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
