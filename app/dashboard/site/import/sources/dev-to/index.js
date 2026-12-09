const fs = require("fs-extra");
const readZip = require("dashboard/site/import/helper/read_zip");
const markdownHTML = require("dashboard/site/import/helper/markdown_html");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// DEV's export (Settings → Extensions → Request an export of your content,
// or Settings → Account on a Forem community) is a zip emailed to you with
// articles.json (every article, drafts included) and comments.json, and an
// images folder if you asked for the images. The comments are never read.
// articles.json is an array of
//
//   { title, slug, path, description, published, published_at, created_at,
//     edited_at, cached_tag_list, main_image, canonical_url, body_markdown,
//     processed_html, ... }
//
// (app/services/exporter/articles.rb in forem/forem). body_markdown is what
// the author wrote, with the YAML front matter DEV's editor keeps at the top
// of it, and DEV's own {% liquid %} tags for embeds. processed_html is what
// DEV published, kept only as a fallback.

const ARTICLES = "articles.json";

const NO_ARTICLES =
  "This zip has no articles.json. Upload the .zip file DEV emailed you, without unzipping it, or its articles.json file.";

// The front matter DEV's editor writes at the top of a post, which the JSON
// already holds in its own fields, and its tags line for a draft whose
// cached_tag_list is empty
const FRONT_MATTER = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function split(text) {
  const markdown = text.replace(/^\uFEFF/, "");
  const match = FRONT_MATTER.exec(markdown);
  if (!match) return { body: markdown, tags: [] };
  const line = /^tags:[ \t]*(.*)$/im.exec(match[1]);
  return {
    body: markdown.slice(match[0].length),
    tags: line ? tagList(line[1].replace(/^\[|\]$/g, "")) : [],
  };
}

// "ruby, #rails" as ["ruby", "rails"]
function tagList(value) {
  if (typeof value !== "string") return [];
  return [
    ...new Set(
      value
        .split(",")
        .map((tag) => tag.replace(/^[\s#'"]+|[\s'"]+$/g, ""))
        .filter(Boolean)
    ),
  ];
}

// DEV's {% embed https://... %}, {% github user/repo %}, {% youtube ID %} and
// the like, each as the address on a line of its own, which is how a post
// embeds a video, a tweet or a repository. A tag that names no address
// ({% details Title %}) is left as it is.
const SERVICES = {
  github: (value) => "https://github.com/" + value,
  youtube: (value) => "https://www.youtube.com/watch?v=" + value,
  vimeo: (value) => "https://vimeo.com/" + value,
  twitter: (value) => "https://x.com/i/status/" + value,
  tweet: (value) => "https://x.com/i/status/" + value,
  codesandbox: (value) => "https://codesandbox.io/s/" + value,
};

// Tags in code (fenced blocks and `inline` spans) are examples, kept as written
function liquid(markdown) {
  let fence = null;
  return markdown
    .split("\n")
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (
          marker &&
          marker[1][0] === fence[0] &&
          marker[1].length >= fence.length
        )
          fence = null;
        return line;
      }
      if (marker) {
        fence = marker[1];
        return line;
      }
      return line.replace(
        /(`[^`]*`)|\{%-?\s*([a-z_]+)[ \t]+([^\s%]+)[^%]*?-?%\}/gi,
        (tag, code, name, value) => {
          if (code) return code;
          if (/^https?:\/\/\S+$/i.test(value)) return "\n\n" + value + "\n\n";
          const service = SERVICES[name.toLowerCase()];
          if (!service || !/^[\w./-]+$/.test(value)) return tag;
          return "\n\n" + service(value) + "\n\n";
        }
      );
    })
    .join("\n");
}

function time(value) {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function address(value) {
  return /^https?:\/\/\S+$/i.test(text(value)) ? text(value) : "";
}

// An article of articles.json as an entry, or null if it has no writing
async function toEntry(article) {
  const markdown = text(article.body_markdown);
  const { body, tags } = split(markdown);

  let html;
  if (body.trim()) html = await markdownHTML(liquid(body));
  else html = text(article.processed_html);
  if (!html.trim()) return null;

  const created = time(article.created_at);
  const published = time(article.published_at);
  const date = published || created;
  const slug = text(article.slug).replace(/-temp-slug-\d+$/, "");
  const cached = tagList(article.cached_tag_list);
  const image = address(article.main_image);

  return {
    title: text(article.title),
    slug: text(article.title) ? undefined : slug,
    html,
    page: false,
    draft: article.published !== true,
    // DEV's address for the post is /username/slug, so its last part is the
    // post's own
    permalink:
      slug && !/-temp-slug-/.test(text(article.slug)) ? "/" + slug : undefined,
    summary: text(article.description),
    tags: cached.length ? cached : tags,
    dateStamp: date,
    created: created || date,
    updated: time(article.edited_at) || date,
    metadata: image ? { thumbnail: image } : {},
  };
}

async function read(sourceFile) {
  let buffer;
  if (/\.json$/i.test(sourceFile)) {
    buffer = await fs.readFile(sourceFile);
  } else {
    const files = await readZip(sourceFile, { only: [ARTICLES] });
    buffer = files.get(ARTICLES);
    if (!buffer) throw new Error(NO_ARTICLES);
  }

  let json;
  try {
    json = JSON.parse(buffer.toString("utf8"));
  } catch (error) {
    throw new Error(
      "This isn't a DEV export: articles.json is not valid JSON.",
      { cause: error }
    );
  }
  if (!Array.isArray(json)) throw new Error(NO_ARTICLES);
  return json.filter((article) => article && typeof article === "object");
}

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading DEV export");

  const articles = await read(sourceFile);

  const entries = [];
  for (let index = 0; index < articles.length; index++) {
    lifecycle.check();
    status(`Reading article ${index + 1} of ${articles.length}`);
    try {
      const entry = await toEntry(articles[index]);
      if (entry) entries.push(entry);
    } catch (error) {
      if (lifecycle.current() && lifecycle.current().signal.aborted)
        throw error;
      console.error("Import: skipped", articles[index].title, error.message);
    }
  }

  if (!entries.length) throw new Error("No articles found in this DEV export.");

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.split = split;
module.exports.liquid = liquid;
module.exports.tagList = tagList;
