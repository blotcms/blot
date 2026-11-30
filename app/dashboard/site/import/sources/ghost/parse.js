// Turns a Ghost export (Settings → Advanced → Import/Export → Export, a JSON
// file) into the entries the importer writes. Exports from Ghost 1 to 5 share
// the shape { db: [{ meta, data: { posts, tags, posts_tags, users,
// posts_authors, posts_meta } }] }; some tools write { data } without db.
//
// Ghost writes links to the site's own pages and images as __GHOST_URL__/...,
// which only the site's address turns back into URLs the importer can fetch.

const GHOST_URL = /__GHOST_URL__/g;
// How Ghost before 4.0 linked to its own images: by their path
const RELATIVE_IMAGE = /(^|["'(\s])\/content\/images\//;

function tables(json) {
  if (!json || typeof json !== "object") throw invalid();
  const db = Array.isArray(json.db) ? json.db[0] : json;
  const data = db && db.data;
  if (!data || !Array.isArray(data.posts)) throw invalid();
  return data;
}

function invalid() {
  return new Error(
    "This doesn't look like a Ghost export. Upload the .json file from Settings → Advanced → Import/Export."
  );
}

// The site's address as an origin and path, without a trailing slash, from
// "example.com" or "https://example.com/blog/"
function parseSiteURL(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
  } catch (e) {
    throw new Error(
      "Please enter your Ghost site's address, like example.com",
      {
        cause: e,
      }
    );
  }
  if (!url.hostname.includes("."))
    throw new Error("Please enter your Ghost site's address, like example.com");
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function byID(rows) {
  const map = new Map();
  for (const row of rows || []) if (row && row.id) map.set(row.id, row);
  return map;
}

// post_id → [row, ...] in sort_order
function joined(rows, key, lookup) {
  const map = new Map();
  for (const row of [...(rows || [])].sort(
    (a, b) => (a.sort_order || 0) - (b.sort_order || 0)
  )) {
    const found = lookup.get(row[key]);
    if (!found) continue;
    if (!map.has(row.post_id)) map.set(row.post_id, []);
    map.get(row.post_id).push(found);
  }
  return map;
}

function time(value) {
  if (!value) return undefined;
  const ms = new Date(value).valueOf();
  return Number.isFinite(ms) ? ms : undefined;
}

function escapeHTML(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// The paragraphs of a post Ghost stored only as Lexical or Mobiledoc JSON
// (exports always carry the rendered HTML too; some made by other tools
// don't). Only the text survives, which beats losing the post.
function paragraphsFromLexical(source) {
  const paragraphs = [];
  const textOf = (node) =>
    typeof node.text === "string"
      ? node.text
      : (node.children || []).map(textOf).join("");
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "root") return (node.children || []).forEach(walk);
    const text = textOf(node).trim();
    if (text) paragraphs.push(text);
  };
  walk(JSON.parse(source).root);
  return paragraphs;
}

function paragraphsFromMobiledoc(source) {
  const sections = JSON.parse(source).sections || [];
  return sections
    .filter((section) => section[0] === 1 && Array.isArray(section[2]))
    .map((section) =>
      section[2]
        .map((marker) => (typeof marker[3] === "string" ? marker[3] : ""))
        .join("")
        .trim()
    )
    .filter(Boolean);
}

function fallbackHTML(post) {
  let paragraphs = [];
  try {
    if (typeof post.lexical === "string")
      paragraphs = paragraphsFromLexical(post.lexical);
    else if (typeof post.mobiledoc === "string")
      paragraphs = paragraphsFromMobiledoc(post.mobiledoc);
  } catch (e) {
    paragraphs = [];
  }
  if (!paragraphs.length && typeof post.plaintext === "string")
    paragraphs = post.plaintext.split(/\n{2,}/).filter((p) => p.trim());
  return paragraphs.map((p) => "<p>" + escapeHTML(p) + "</p>").join("\n");
}

function parse(json, siteURL) {
  const data = tables(json);
  const tags = joined(data.posts_tags, "tag_id", byID(data.tags));
  const authors = joined(data.posts_authors, "author_id", byID(data.users));
  const meta = new Map(
    (data.posts_meta || []).filter(Boolean).map((row) => [row.post_id, row])
  );
  const base = siteURL || "";
  const resolve = (value) =>
    typeof value === "string" ? value.replace(GHOST_URL, base) : value;

  const entries = [];
  const authorNames = new Set();

  for (const post of data.posts) {
    if (!post || typeof post !== "object") continue;

    // Ghost 1 marks a page with page: true, later versions with type: "page"
    const page = post.type === "page" || post.page === true || post.page === 1;
    if (post.type && post.type !== "post" && post.type !== "page") continue;

    let html = post.html;
    if (typeof html !== "string" || !html.trim()) html = fallbackHTML(post);
    if (!html.trim()) continue;

    const names = (authors.get(post.id) || [])
      .map((user) => user.name)
      .filter(Boolean);
    names.forEach((name) => authorNames.add(name));

    const metadata = {};
    // Ghost before 4.0 wrote its own images as paths (/content/images/...)
    let image = resolve(post.feature_image);
    if (image && base && !/^https?:\/\//i.test(image)) {
      try {
        image = new URL(image, base + "/").href;
      } catch (e) {
        image = "";
      }
    }
    if (image && /^https?:\/\//i.test(image)) metadata.thumbnail = image;

    const extra = meta.get(post.id) || {};
    const summary =
      post.custom_excerpt || extra.meta_description || post.meta_description;

    entries.push({
      id: post.id,
      title: post.title || "",
      slug: post.slug,
      html: resolve(html),
      page,
      draft: post.status === "draft",
      permalink: post.slug ? "/" + post.slug + "/" : undefined,
      summary: summary ? String(summary).replace(/\s+/g, " ").trim() : "",
      tags: (tags.get(post.id) || [])
        .filter(
          (tag) =>
            tag.visibility !== "internal" &&
            tag.name &&
            !String(tag.name).startsWith("#")
        )
        .map((tag) => tag.name),
      authors: names,
      dateStamp:
        time(post.published_at) ||
        time(post.created_at) ||
        time(post.updated_at),
      created: time(post.created_at),
      updated: time(post.updated_at) || time(post.created_at),
      metadata,
    });
  }

  // A site with one author doesn't need an Author line on every post
  if (authorNames.size > 1)
    for (const entry of entries)
      if (entry.authors.length)
        entry.metadata.author = entry.authors.join(", ");

  for (const entry of entries) delete entry.authors;

  return entries;
}

// Whether the export links to the site's own images, as __GHOST_URL__/... or
// (before Ghost 4) as /content/images/..., which only the site's address
// can resolve
function needsSiteURL(json) {
  return tables(json).posts.some(
    (post) =>
      post &&
      [post.html, post.feature_image].some(
        (value) =>
          typeof value === "string" &&
          (value.includes("__GHOST_URL__") || RELATIVE_IMAGE.test(value))
      )
  );
}

module.exports = parse;
module.exports.parseSiteURL = parseSiteURL;
module.exports.needsSiteURL = needsSiteURL;
