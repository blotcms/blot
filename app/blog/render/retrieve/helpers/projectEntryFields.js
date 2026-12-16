// Entry-list locals (allEntries, recentEntries, archives, posts, tagged...)
// historically loaded every entry in full, including the rendered HTML body.
// parseTemplate now records which entry fields a view actually references in
// retrieve metadata, e.g.
//
//   retrieve.allEntries === { fields: { title: true, url: true } }
//
// When that metadata carries a `fields` map we can safely drop the large,
// unreferenced body fields from each entry before they enter res.locals. This
// keeps list/archive pages from holding megabytes of entry HTML in memory for
// content the template never renders.
//
// Notes:
//   - A local without a `fields` map is left untouched: `retrieve.posts === {}`
//     (the list is referenced but no heavy field is) and
//     `retrieve.allEntries === { length: true }` (non-field access only) both
//     mean "nothing to project", so we strip nothing.
//   - Only the fields in HEAVY_FIELDS are ever removed. Everything the render
//     pipeline relies on (url, tags, dateStamp, metadata, thumbnail, ...) is
//     always kept, so augment() and friends keep working.

// Large, render-only fields. None of these are read by the render pipeline
// itself (blog/render/load/augment.js, ...), only by templates.
const HEAVY_FIELDS = ["html", "body", "teaser", "teaserBody", "summary"];

// Given the full retrieve object and the alias keys a retrieve module answers
// to (e.g. ["all_entries"]), work out the union of referenced
// entry fields. Returns null when projection must be skipped: either no alias
// is referenced, or an alias is referenced without a `fields` map (an empty
// `{}`, or non-field access such as `all_entries.length`).
function resolveFields(retrieve, keys) {
  if (!retrieve || typeof retrieve !== "object") return null;

  let referenced = false;
  const merged = {};

  for (let i = 0; i < keys.length; i++) {
    const value = retrieve[keys[i]];

    if (value === undefined) continue;

    referenced = true;

    if (
      !value ||
      typeof value !== "object" ||
      !value.fields ||
      typeof value.fields !== "object"
    ) {
      return null;
    }

    Object.keys(value.fields).forEach(function (field) {
      merged[field] = true;
    });
  }

  return referenced ? merged : null;
}

// Mutates the entries in place, deleting heavy fields the template does not
// reference. Accepts either a list of entries (allEntries, posts, ...) or a
// single entry object (latestEntry). Entries handed to retrieve modules are
// always freshly parsed (or freshly cloned, in the case of the posts/tagged
// caches) so in-place deletion never touches shared or frozen instances.
// Returns the same value it was given for convenience.
function projectEntryFields(entries, retrieve, keys) {
  const isList = Array.isArray(entries);
  const list = isList ? entries : entries ? [entries] : [];

  if (!list.length) return entries;

  const fields = resolveFields(retrieve, Array.isArray(keys) ? keys : [keys]);

  if (!fields) return entries;

  const strip = HEAVY_FIELDS.filter(function (field) {
    return !fields[field];
  });

  if (!strip.length) return entries;

  for (let k = 0; k < list.length; k++) {
    const entry = list[k];

    if (!entry || typeof entry !== "object") continue;

    for (let j = 0; j < strip.length; j++) {
      if (entry[strip[j]] !== undefined) delete entry[strip[j]];
    }
  }

  return entries;
}

// The heavy fields a model's cached read must keep for these aliases: the
// ones projectEntryFields would leave, so the model strips the rest before
// storing. undefined (keep them all) when projection would be skipped.
function heavyFieldsToKeep(retrieve, keys) {
  const fields = resolveFields(retrieve, Array.isArray(keys) ? keys : [keys]);
  if (!fields) return undefined;
  return HEAVY_FIELDS.filter(function (field) {
    return fields[field];
  });
}

projectEntryFields.HEAVY_FIELDS = HEAVY_FIELDS;
projectEntryFields.heavyFieldsToKeep = heavyFieldsToKeep;
projectEntryFields.resolveFields = resolveFields;

module.exports = projectEntryFields;
