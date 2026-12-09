const fs = require("fs-extra");
const { posix } = require("path");
const htmlAssets = require("dashboard/site/import/helper/html_assets");
const importEntries = require("dashboard/site/import/helper/import_entries");
const {
  batched,
  load,
} = require("dashboard/site/import/helper/archive_batches");
const lifecycle = require("dashboard/site/import/lifecycle");

// Tumblr's own export (Settings → the blog → Export) is a zip, or several of
// them for a big blog, with
//
//   posts/html/<post id>.html     one page for each post (older exports keep
//                                 them in posts/<post id>.html), and
//                                 posts/posts_index.html, which is not read
//   media/<post id>_<n>.<ext>     the post's images, or <post id>.<ext> for
//                                 one, and its videos
//   conversations/                private messages: never opened
//
// A post's page is its body, then a footer with the date it was posted and
// its tags. Its images are written "../../media/<file>". The page is read in
// the sandbox only (the "tumblr-export-post" reader), and its images are read
// from the archive and re-encoded in the sandbox (helper/local_images.js), the
// <img> pointing at the copy. Nothing is fetched from Tumblr. A photo of the
// post that its page doesn't show (older photo posts keep it in media/ alone)
// is put at the top of it. Videos and audio are not imported.
//
// The export has the blog's drafts as well as its posts, and its reblogs.
// Only a page with no date is taken for a draft.

const PAGE = /(^|\/)posts\/(?:html\/)?(\d+)\.html$/i;
const MEDIA = /(^|\/)media\/([^/]+)$/i;
const IMAGE = /\.(jpe?g|png|gif|webp)$/i;

const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

const NO_POSTS =
  "This zip has no posts. Upload the .zip file Tumblr prepared when you exported your blog, without unzipping it.";

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

// "June 3rd, 2012 4:12pm" as a time (UTC: the page doesn't give a zone)
function parseTimestamp(text) {
  const match =
    /^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:,?\s+(\d{1,2}):(\d{2})\s*([ap]m)?)?/i.exec(
      String(text || "").trim()
    );
  if (!match) return undefined;
  const month = MONTHS.indexOf(match[1].toLowerCase());
  if (month === -1) return undefined;
  let hour = Number(match[4] || 0);
  if (match[6]) hour = (hour % 12) + (match[6].toLowerCase() === "pm" ? 12 : 0);
  const time = Date.UTC(
    Number(match[3]),
    month,
    Number(match[2]),
    hour,
    Number(match[5] || 0)
  );
  return Number.isFinite(time) ? time : undefined;
}

// The post has no title, so its file is named after its first words
const NAME_WORDS = 6;

function nameOf(text, hasImages) {
  const words = String(text || "")
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
  if (words) return words.slice(0, NAME_WORDS).join(" ");
  return hasImages ? "Photo" : "Post";
}

function pathOf(canonical) {
  try {
    const path = new URL(canonical).pathname;
    return path && path !== "/" ? path : undefined;
  } catch (error) {
    return undefined;
  }
}

// The media of every archive: for each, its place, by the post it belongs to
// and by its file's name. A name is only a key, never a path.
function mediaIndex(archives) {
  const byPost = new Map();
  const byBase = new Map();

  archives.forEach((archive, index) => {
    for (const name of archive.names("")) {
      const match = MEDIA.exec(name);
      if (!match || !IMAGE.test(name)) continue;
      const base = match[2];
      const size = archive.entries.get(name).uncompressedSize;
      const ref = { archive: index, name, size, base };

      if (!byBase.has(base)) byBase.set(base, ref);

      const post = /^(\d+)(?:_(\d+))?\.[^.]+$/.exec(base);
      if (post) {
        if (!byPost.has(post[1])) byPost.set(post[1], []);
        byPost.get(post[1]).push({ ...ref, n: Number(post[2] || 0) });
      }
    }
  });

  return { byPost, byBase };
}

// The entry for a post's page, whose images are refs into the archives, read
// when it is written (see main)
async function toEntry(id, page, media) {
  const { fields, html: body } = await htmlAssets.read(
    "tumblr-export-post",
    page
  );
  const html = body.replace(/\[\[MORE\]\]/g, "");

  const refs = [];
  const used = new Set();
  const take = (ref) => {
    if (ref.size > MAX_IMAGE_BYTES || used.has(ref.name)) return;
    used.add(ref.name);
    return ref;
  };
  const posters = new Set(fields.posters.map((src) => posix.basename(src)));

  // What the page shows, where it shows it. A file the archive lacks (or
  // that is too big) leaves no image: its reference is removed.
  const markers = [];
  for (const src of fields.media) {
    const found = media.byBase.get(posix.basename(src));
    const ref = found && take(found);
    if (ref) refs.push({ ...ref, marker: src });
    else markers.push({ marker: src, data: null });
  }

  // What the page doesn't show: the post's other photos, in order
  const rest = (media.byPost.get(id) || [])
    .filter((ref) => !posters.has(ref.base))
    .sort((a, b) => a.n - b.n);
  const lead = [];
  for (const candidate of rest) {
    const ref = take(candidate);
    if (ref) lead.push(ref);
  }
  refs.unshift(...lead);

  if (!html.trim() && !refs.length) return null;

  const time = parseTimestamp(fields.timestamp);
  return {
    title: fields.title,
    slug: fields.title || nameOf(fields.excerpt, !!refs.length),
    html,
    images: markers,
    refs,
    page: false,
    draft: !time,
    permalink: (fields.canonical && pathOf(fields.canonical)) || "/post/" + id,
    tags: fields.tags,
    dateStamp: time,
    created: time,
    updated: time,
    metadata: {},
  };
}

// archives: an opened Archive (helper/archive.js) for each zip, in the order
// they were uploaded
async function main(archives, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Tumblr export");

  // Each post's page, once, whichever zip it is in
  const pages = new Map();
  archives.forEach((archive, index) => {
    for (const name of archive.names("")) {
      const match = PAGE.exec(name);
      if (!match || pages.has(match[2])) continue;
      if (archive.entries.get(name).uncompressedSize > MAX_PAGE_BYTES) continue;
      pages.set(match[2], { archive: index, name });
    }
  });

  if (!pages.size) throw new Error(NO_POSTS);

  const media = mediaIndex(archives);
  const ids = [...pages.keys()].sort(
    (a, b) => a.length - b.length || (a < b ? -1 : 1)
  );
  const entries = [];
  let read = 0;

  for (let index = 0; index < archives.length; index++) {
    const mine = ids.filter((id) => pages.get(id).archive === index);
    const byName = new Map(mine.map((id) => [pages.get(id).name, id]));

    await archives[index].each([...byName.keys()], async (name, local) => {
      lifecycle.check();
      status(`Reading post ${++read} of ${pages.size}`);
      const id = byName.get(name);
      try {
        const made = await toEntry(
          id,
          (await fs.readFile(local)).toString("utf8"),
          media
        );
        if (made) entries.push({ id, made });
      } catch (error) {
        // One page the sandbox can't read is skipped, as a post that fails
        // later is
        const current = lifecycle.current();
        if (current && current.signal.aborted) throw error;
        console.error("Import: skipped Tumblr post", id, error.message);
      }
    });
  }

  entries.sort(
    (a, b) =>
      a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  const made = entries.map((entry) => entry.made);

  if (!made.length) throw new Error("No posts found in this Tumblr export.");

  // The images of a group of posts are read when the first of them is
  // written, and let go when the next group's are
  const batches = batched(made);
  let loaded = { batch: -1, data: new Map() };

  async function prepare(entry) {
    if (loaded.batch !== entry.batch) {
      loaded = { batch: -1, data: new Map() };
      loaded = {
        batch: entry.batch,
        data: await load(archives, batches[entry.batch]),
      };
    }

    for (const ref of entry.refs) {
      const data = loaded.data.get(ref.archive + ":" + ref.name);
      const image = { name: ref.base, data };
      if (ref.marker) image.marker = ref.marker;
      entry.images.push(image);
    }
    delete entry.refs;
    return entry;
  }

  return importEntries(made, outputDirectory, status, { prepare });
}

module.exports = main;
module.exports.parseTimestamp = parseTimestamp;
module.exports.nameOf = nameOf;
