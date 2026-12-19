const debug = require("debug")("blot:build:prepare");
const _ = require("lodash");
const falsy = require("./falsy");
const cheerio = require("cheerio");

const decode = require("he").decode;

const normalize = require("../../helper/urlNormalizer");
const pathNormalizer = require("../../helper/pathNormalizer");
const type = require("../../helper/type");

const makeSlug = require("../../helper/makeSlug");
const metadataCaseInsensitive = require("../../helper/metadataCaseInsensitive");
const ensure = require("../../helper/ensure");
const Model = require("../../models/entry").model;

const internalLinks = require("./internalLinks");
const isHidden = require("./isHidden");
const Summary = require("./summary");
const Teaser = require("./teaser");
const Title = require("./title");
const Tags = require("./tags");

const overwrite = [
  "summary",
  "title",
  "titleTag",
  "body",
  "slug",
  "summary",
  "teaser",
  "teaserBody",
];

function canOverwrite(key) {
  return overwrite.indexOf(key) > -1;
}

// The overwritable fields which hold HTML, not text. Front matter replaces
// these with whatever string the author wrote, after the plugins (including
// folderAssets) have already run, so build/index.js bakes them separately.
const markup = ["titleTag", "body", "teaser", "teaserBody"];

const modelKeyByLower = Object.keys(Model).reduce((acc, modelKey) => {
  acc[modelKey.toLowerCase()] = modelKey;
  return acc;
}, {});

// Front matter reads "title: 537" as the number 537, though the author meant
// the text. Numbers stand for their text in the text fields (title, slug,
// summary), not in the markup ones.
function asText(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : value;
}

function overrideValue(canonical, value) {
  return markup.indexOf(canonical) > -1 ? value : asText(value);
}

// Maps each front matter key which overwrites an entry field to that
// field's name: { Teaser: "teaser" }. Keys are case-insensitive.
function overrides(metadata) {
  const result = {};

  for (const key in metadata) {
    const canonical = modelKeyByLower[key.toLowerCase()];

    if (
      canOverwrite(canonical) &&
      type(overrideValue(canonical, metadata[key]), Model[canonical])
    )
      result[key] = canonical;
  }

  return result;
}

// The markup fields front matter has overwritten, e.g. ["teaser"].
function overriddenMarkupFields(metadata) {
  const fields = _.values(overrides(metadata));

  return markup.filter(function (field) {
    return fields.indexOf(field) > -1;
  });
}

// id: 'number', // this is handled by save
// created: 'number', // this is handled by save
// url: 'string', // this is handled by set
// scheduled: scheduled, // this is handled by set

// makeSlug turns "&amp;" into "and" and drops a bare "&". A title read from
// the document's markup used to reach it escaped (cheerio 0.22 with
// decodeEntities: false); now it arrives as text, so put the escape back.
// Real entities, e.g. "&amp;" or "&eacute;", are left alone.
function escapeAmpersands(title) {
  return title.replace(/&(?![a-z][a-z0-9]*;|#\d+;|#x[0-9a-f]+;)/gi, "&amp;");
}

function Prepare(entry, options = {}) {
  ensure(entry, "object")
    .and(entry.path, "string")
    .and(entry.size, "number")
    .and(entry.html, "string")
    .and(entry.updated, "number")
    .and(entry.draft, "boolean")
    .and(entry.metadata, "object");

  const metadataByLowercaseKey = metadataCaseInsensitive(entry.metadata);

  function metadataValue(key) {
    if (entry.metadata[key] !== undefined) return entry.metadata[key];
    return metadataByLowercaseKey[key.toLowerCase()];
  }

  // The best areas of for speed improvements lie
  // in the next four blocks!

  debug(entry.path, "Generating cheerio");
  const $ = cheerio.load(
    entry.html,
    {
      decodeEntities: false,
      withDomLvl1: false, // this may cause issues?
    },
    false
  );
  debug(entry.path, "Generated  cheerio");

  // store titleTag, teaser, remainder;

  // var body = teaser + remainder;
  // var html = titleTag + body;

  // We sometimes fall back to generating a title from the path to the
  // file. We need to know the full path to determine if part of the
  // file's name, from which the title may be generated, includes some
  // part of the date, e.g. /2018/10-10 Hello.jpg. We want to make sure
  // the title is 'Hello' and not '10-10 Hello'. But we can't just use
  // the plain path because some clients, like Dropbox, send the case
  // sensitive name with the update. So we form a temporary variable,
  // pathWithCaseSensitiveName to use to generate a title...
  let pathWithCaseSensitiveName = "";

  if (entry.path && entry.name) {
    pathWithCaseSensitiveName =
      require("path").dirname(entry.path) + "/" + entry.name;
  }

  debug(entry.path, "Generating title from", pathWithCaseSensitiveName);
  const parsedTitle = Title($, pathWithCaseSensitiveName, {
    titlecase: options.titlecase,
  });
  entry.title = parsedTitle.title;
  entry.titleTag = parsedTitle.tag;
  entry.body = parsedTitle.body;
  debug(entry.path, "Generated  title", entry.title);

  debug(entry.path, "Generating summary");
  // We pass in the metadata title in case it exists to prevent
  // a bug which surfaces when the file contains title metadata
  let title = entry.title;
  const metadataTitle = asText(metadataValue("title"));
  if (type(metadataTitle, Model.title)) title = metadataTitle;
  // The summary is plain text, so strip the teaser marker from the parsed
  // HTML first, while we still know which text is inside code blocks.
  const htmlWithoutBreakPoint = Teaser.stripBreakPoint(entry.html);
  const $summary =
    htmlWithoutBreakPoint === entry.html
      ? $
      : cheerio.load(
          htmlWithoutBreakPoint,
          { decodeEntities: false, withDomLvl1: false },
          false
        );
  // The subtitle element belongs to $, so pass it only when the summary
  // reads the same tree (a teaser break makes it parse the HTML again)
  entry.summary = Summary($summary, title || "", {
    subtitle: $summary === $ ? parsedTitle.subtitle : null,
  });
  debug(entry.path, "Generated  summary");

  debug(entry.path, "Generating internal links");
  entry.internalLinks = internalLinks($summary, options.blogID);
  debug(entry.path, "Generated internal links");

  debug(entry.path, "Generating teasers");
  entry.teaser = Teaser(entry.html) || entry.html;
  entry.teaserBody = Teaser(entry.body) || entry.body;
  entry.more = entry.teaser !== entry.html;
  entry.html = htmlWithoutBreakPoint;
  entry.body = Teaser.stripBreakPoint(entry.body);
  debug(entry.path, "Generated  teasers");

  debug(entry.path, "Generating makeSlug");
  entry.slug = makeSlug(
    (typeof metadataTitle === "string" && metadataTitle) ||
      escapeAmpersands(entry.title)
  );
  debug(entry.path, "Generated  makeSlug");

  debug(entry.path, "Generating tags");
  let tags = [];

  const metadataTags = metadataValue("tags");

  if (metadataTags) {
    if (Array.isArray(metadataTags)) {
      tags = metadataTags.map((tag) => String(tag));
    } else if (typeof metadataTags === "string") {
      tags = metadataTags.split(",");
    }
  }

  tags = Tags(entry.path, tags);
  tags = _(tags)
    .map(function (tag) {
      return tag.trim();
    })
    .compact(tags)
    .uniq()
    .value();

  entry.tags = tags;
  debug(entry.path, "Generated  tags");

  debug(entry.path, "Generating booleans");

  entry.deleted = false;

  // An entry is a draft if it has draft: yes in its metadata, or if it is inside
  // a folder called drafts.
  if (truthy(metadataValue("draft"))) entry.draft = true;

  // An entry becomes a page if it:
  // begins with an underscore
  // or is inside a folder called 'pages'
  // or has 'Page: yes' in its metadata
  // or has 'Menu: X' in its metadata, page is implied
  entry.page =
    isHidden(entry.path) ||
    isPage(entry.path) ||
    truthy(metadataValue("page")) ||
    metadataValue("menu") !== undefined;

  // An entry is only added to the menu:
  // if it is a page
  // and it does not start with an underscore
  // and it does not have defined, falsy (e.g. 'no') menu metadata
  entry.menu =
    entry.page &&
    !isHidden(entry.path) &&
    (metadataValue("menu") === undefined || truthy(metadataValue("menu")));

  debug(entry.path, "Generated  booleans");

  debug(entry.path, "Generating permalink");
  // Add the permalink automatically if the metadata
  // declared a page with no permalink set. We can't
  // do this earlier, since we don't know the slug then
  let permalinkCandidates = [
    metadataValue("permalink"),
    metadataValue("link"),
    metadataValue("url"),
  ];

  permalinkCandidates = permalinkCandidates
    .filter(
      (candidate) =>
        candidate &&
        type(candidate, "string") &&
        candidate.indexOf("://") === -1
    )
    .map(normalize)
    .filter((candidate) => candidate !== "");

  entry.permalink = permalinkCandidates.shift() || "";
  debug(entry.path, "Generated  permalink");

  debug(entry.path, "Generating meta-overwrite");

  const overridden = overrides(entry.metadata);

  for (const key in overridden)
    entry[overridden[key]] = overrideValue(
      overridden[key],
      entry.metadata[key]
    );

  debug(entry.path, "Generated  meta-overwrite");

  debug(entry.path, "Generating decoding");
  entry.title = decode(entry.title);
  entry.summary = decode(entry.summary);
  for (const tag in entry.tags) entry.tags[tag] = decode(entry.tags[tag]);
  debug(entry.path, "Generated  decoding");

  return entry;
}

function truthy(str) {
  return !falsy(str);
}

function isPage(path) {
  return (
    pathNormalizer(path).toLowerCase().startsWith("/page/") ||
    pathNormalizer(path).toLowerCase().startsWith("/pages/")
  );
}

module.exports = Prepare;
module.exports.overriddenMarkupFields = overriddenMarkupFields;
