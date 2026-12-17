const fs = require("fs-extra");
const { posix } = require("path");
const importEntries = require("../../helper/import_entries");
const { batched, load } = require("../../helper/archive_images");
const lifecycle = require("../../lifecycle");

// A Day One JSON export (File → Export → JSON, in the Mac or iOS app) is a
// zip of
//
//   Journal.json          one file for each journal, named after it ("Travel.json")
//   photos/<md5>.<type>   the photos of every journal (type is "jpeg", "png"...)
//   videos/, audios/, pdfs/
//
// A journal file is { metadata, entries: [...] } and an entry is
//
//   { uuid, creationDate, modifiedDate, timeZone, text, richText, tags,
//     starred, isPinned, location, weather, photos: [{ identifier, md5, type }] }
//
// text is Markdown, whose first line is the entry's title, and which refers to
// a photo by ![](dayone-moment://<identifier>). A video, audio file or PDF is
// referred to by dayone-moment:/video/<id>, /audio/ and /pdfAttachment/. The
// Markdown is used as it is, so is not parsed here; richText, the location and
// the weather are never read.
//
// An entry is one post: its title from the first line when that is a heading,
// else it is named after its first words; its date in the time zone it was
// written in; its tags, with "starred" for a starred entry and, when the
// export has several journals, the journal's name. Photos go where the text
// had them (a photo the text doesn't mention goes at the end), re-encoded in
// the sandbox (helper/local_images.js). Videos, audio and PDFs are not
// imported, and the references to them are removed.
//
// Several zips may be given, as a big export is split. Only the journals' JSON
// and the photos they name are read, a few entries' photos at a time.

const JOURNAL = /(^|\/)([^/]+)\.json$/i;
const PHOTO = /(^|\/)photos\/([^/]+)$/i;
const IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|tiff?)$/i;

const NO_ENTRIES =
  "This zip has no journal entries. In Day One, choose File → Export → JSON, and upload the .zip file without unzipping it.";

// A journal's JSON is read whole
const MAX_JSON_BYTES = 128 * 1024 * 1024;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

const MOMENT = /!\[[^\]]*\]\(<?dayone-moment:\/\/([A-Za-z0-9-]{1,128})>?\)/g;
// Anything else Day One refers to, a video or audio file or a PDF
const OTHER_MOMENT =
  /!?\[[^\]]*\]\(<?dayone-(?:moment:\/(?!\/)|(?:video|audio|pdf):\/\/)[^)]*\)/g;

// Markdown's backslash escapes, as Day One writes them ("1\. A day")
function unescape(text) {
  return text.replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, "$1");
}

// The first line as the title, if it is a heading: { title, text } with the
// line taken off the text
function splitTitle(text) {
  // A closing run of # needs a space before it: "# Learning C#" keeps its #
  const match =
    /^[ \t]*#{1,6}[ \t]+([^\n]*?)(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { title: "", text };
  const title = unescape(match[1]).replace(MOMENT, "").trim();
  return { title, text: text.slice(match[0].length).replace(/^\s*\n/, "") };
}

// The entry has no title, so its file is named after its first words
const NAME_WORDS = 6;

function nameOf(text) {
  const words = text
    .replace(MOMENT, " ")
    .replace(OTHER_MOMENT, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
  return words ? words.slice(0, NAME_WORDS).join(" ") : "Entry";
}

// The time as the person who wrote it saw the clock: the entry's moment in
// its time zone, written as if it were UTC, as that is the date the post is
// filed under. A time zone the runtime doesn't know leaves the moment alone.
function wallClock(iso, timeZone) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return undefined;
  if (typeof timeZone !== "string" || !timeZone) return time;

  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    }).formatToParts(new Date(time));
    const get = (type) =>
      Number(parts.find((part) => part.type === type).value);
    const local = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second")
    );
    return time + (local - Math.floor(time / 1000) * 1000);
  } catch (error) {
    return time;
  }
}

// The photos of every archive by their md5, which names the file whatever
// its extension: { archive, name, size, base }
function photoIndex(archives) {
  const byMD5 = new Map();

  archives.forEach((archive, index) => {
    for (const name of archive.names("")) {
      const match = PHOTO.exec(name);
      if (!match || !IMAGE.test(name)) continue;
      const base = match[2];
      const size = archive.entries.get(name).uncompressedSize;
      if (size > MAX_IMAGE_BYTES) continue;
      const stem = base.replace(/\.[^.]*$/, "").toLowerCase();
      if (!byMD5.has(stem))
        byMD5.set(stem, { archive: index, name, size, base });
    }
  });

  return byMD5;
}

// The entry for one of a journal's, or null when it has nothing to import
function toEntry(raw, journal, photos) {
  if (!raw || typeof raw !== "object") return null;

  let text =
    typeof raw.text === "string"
      ? raw.text
          .replace(/\r\n?/g, "\n")
          // The other forms of a photo's reference, and <> around it
          .replace(
            /\(<?dayone-(?:moment:\/\/|moment:\/photo\/|photo:\/\/)([A-Za-z0-9-]{1,128})>?\)/g,
            "(dayone-moment://$1)"
          )
      : "";
  const given = Array.isArray(raw.photos)
    ? raw.photos.filter(
        (photo) => photo && typeof photo.identifier === "string"
      )
    : [];

  // Photos the text doesn't refer to go at the end of it
  const mentioned = new Set();
  for (const match of text.matchAll(MOMENT)) mentioned.add(match[1]);
  for (const photo of given)
    if (!mentioned.has(photo.identifier))
      text =
        text.replace(/\s*$/, "") +
        `\n\n![](dayone-moment://${photo.identifier})`;

  const hadOther = OTHER_MOMENT.test(text);
  OTHER_MOMENT.lastIndex = 0;
  text = text.replace(OTHER_MOMENT, "");

  const { title, text: body } = splitTitle(text);

  // What each reference becomes: the photo's file, or nothing (the export
  // lacks it, or it is too big)
  const refs = [];
  const missing = [];
  const identifiers = new Set();
  for (const match of body.matchAll(MOMENT)) identifiers.add(match[1]);

  for (const identifier of identifiers) {
    const photo = given.find((item) => item.identifier === identifier);
    const md5 =
      photo && typeof photo.md5 === "string" ? photo.md5.toLowerCase() : "";
    const found = md5 && photos.get(md5);
    const marker = "dayone-moment://" + identifier;
    if (found) refs.push({ ...found, marker });
    else missing.push({ marker, data: null });
  }

  if (!body.replace(MOMENT, "").trim() && !refs.length && !title) return null;

  const time = wallClock(raw.creationDate, raw.timeZone);
  const tags = (Array.isArray(raw.tags) ? raw.tags : [])
    .filter((tag) => typeof tag === "string" && tag.trim())
    .map((tag) => tag.trim());
  if (journal && !tags.includes(journal)) tags.push(journal);
  if (raw.starred === true && !tags.includes("starred")) tags.push("starred");

  return {
    title,
    slug: title || nameOf(body),
    // The Markdown is the post: there is no HTML to read
    html: "",
    content: body,
    images: missing,
    refs,
    page: false,
    draft: false,
    // Set when the body had photos, videos or audio, which may all be left out
    hadMedia: hadOther || mentioned.size + given.length > 0,
    tags,
    dateStamp: time,
    created: time,
    updated: wallClock(raw.modifiedDate, raw.timeZone) || time,
    metadata: {},
  };
}

// Once the photos are placed, the references to those left out have gone and
// leave their blank lines behind: a run of them becomes one blank line. An
// entry that had only photos and videos, none of them imported, has no body
// and is not a post.
function afterImages(entry) {
  const hadMedia = entry.hadMedia;
  delete entry.hadMedia;

  if (typeof entry.content === "string") {
    entry.content = entry.content
      .replace(/\n[ \t]*(?:\n[ \t]*){2,}/g, "\n\n")
      // Blank lines only: leading spaces may make an indented code block
      .replace(/^(?:[ \t]*\n)+/, "")
      .replace(/\s+$/, "");
    if (hadMedia && !entry.content) return null;
  }

  return entry;
}

// archives: an opened Archive (helper/archive.js) for each zip, in the order
// they were uploaded
async function main(archives, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Day One export");

  const journals = [];
  archives.forEach((archive) => {
    for (const name of archive.names(""))
      if (JOURNAL.test(name) && !PHOTO.test(name))
        journals.push({ archive, name });
  });

  if (!journals.length) throw new Error(NO_ENTRIES);

  const photos = photoIndex(archives);
  const entries = [];
  let found = false;

  for (const { archive, name } of journals) {
    lifecycle.check();
    let json;
    try {
      json = JSON.parse(
        (await archive.buffer(name, MAX_JSON_BYTES)).toString("utf8")
      );
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!json || !Array.isArray(json.entries)) continue;
    found = true;

    // The journal's name tags its entries when there are several
    const journal =
      journals.length > 1 ? posix.basename(name).replace(/\.json$/i, "") : "";

    for (const raw of json.entries) {
      lifecycle.check();
      const made = toEntry(raw, journal, photos);
      if (made) entries.push(made);
    }
  }

  if (!found || !entries.length) throw new Error(NO_ENTRIES);

  // The photos of a group of entries are read when the first of them is
  // written, and let go when the next group's are
  const batches = batched(entries);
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
      entry.images.push({ name: ref.base, data, marker: ref.marker });
    }
    delete entry.refs;
    return entry;
  }

  return importEntries(entries, outputDirectory, status, {
    prepare,
    afterImages,
  });
}

module.exports = main;
module.exports.splitTitle = splitTitle;
module.exports.afterImages = afterImages;
module.exports.nameOf = nameOf;
module.exports.wallClock = wallClock;
