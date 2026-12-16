// Gives blogs' templates an explicit image_zoom, before the Zoomer site
// setting is removed and only templates decide (#3351).
//
// Bundled templates now declare image_zoom, which their settings page shows
// as a "Zoom images" switch, and a blog's new copy starts from the blog's old
// Zoomer setting (models/template/clone.js). Copies made before that have no
// image_zoom, so they follow the blog's setting with no switch to show. This
// writes the blog's setting into each such copy, so the switch appears and
// the site looks exactly as it did.
//
// Once the site setting goes, a template without image_zoom has no zoom. So
// for a blog with Zoomer on, every template it owns that lacks image_zoom
// gets image_zoom: true too: copies of retired bundled templates and of
// Keynote, Gallery and Album, and templates not copied from a bundled one.
// For a blog with Zoomer off they are left alone: no image_zoom already
// means no zoom.
//
// Only templates stored in Redis. A template in the blog's folder
// (localEditing) is the customer's file and is never written: those sites
// lose zoom when the site setting goes, as the maintainer chose.
//
// A blog with Zoomer on that runs a bundled template directly can't be given
// a value (the bundled template is shared, and defaults to no zoom), so it is
// listed: give it its own copy with image_zoom: true before the site setting
// goes.
//
// The value written is the one the template already resolves to, so pages
// don't change: no manifest rebuild. The blog's cacheID is still bumped when
// the copy is its installed template (setMetadata), so writes are spaced out.
//
// Safe to stop and re-run: a copy that has image_zoom is skipped.
//
// Dry run by default. Pass --apply to write.
// Usage: node scripts/template/backfill-image-zoom.js [--apply]

const eachBlog = require("../each/blog");
const eachTemplate = require("../each/template");
const Template = require("../../app/models/template");

// Between writes, so purges and re-renders don't all land at once
const PAUSE_MS = 50;

const apply = process.argv.includes("--apply");

const totals = {
  seen: 0,
  folder: 0,
  notBundled: 0,
  noSwitch: 0,
  bundledInstalled: 0,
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

  const locals = template.locals || {};

  if (typeof locals.image_zoom === "boolean") {
    totals.hasValue++;
    return;
  }

  const zoom = blog.plugins && blog.plugins.zoom;

  if (zoom && zoom.enabled) return true;

  const source = template.cloneFrom;

  if (typeof source !== "string" || !source.startsWith("SITE:")) {
    totals.notBundled++;
    return;
  }

  if (!(await bundledDeclares(source))) {
    totals.noSwitch++;
    return;
  }

  return false;
}

// Every blog, including those that own no templates
function checkInstalled(blog) {
  const zoom = blog.plugins && blog.plugins.zoom;
  const installed = blog.template;

  if (
    zoom &&
    zoom.enabled &&
    typeof installed === "string" &&
    installed.startsWith("SITE:")
  ) {
    totals.bundledInstalled++;
    console.log(
      `Zoomer on, running ${installed} directly: ${blog.id} (needs its own copy)`
    );
  }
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
  await eachBlog((user, blog) => checkInstalled(blog));

  console.log(
    `Templates seen: ${totals.seen}.`,
    `In folders: ${totals.folder}.`,
    `Not copied from a bundled template: ${totals.notBundled}.`,
    `Copies of templates without the switch: ${totals.noSwitch}.`,
    `Zoomer on and running a bundled template directly: ${totals.bundledInstalled}.`,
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
