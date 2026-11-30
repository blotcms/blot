const fs = require("fs-extra");
const download = require("dashboard/site/import/helper/download");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");
const htmlAssets = require("dashboard/site/import/helper/html_assets");
const config = require("config");
const parse = require("./parse");
const v2 = require("./v2");

// The most posts the keyless v1 API returns in one page
const PAGE = 50;
// A blog bigger than this is one to import by hand
const MAX_POSTS = 20 * 1000;

// Tumblr's v2 API with the consumer key when there is one, else the keyless
// v1 API, which answers 429 to requests from AWS
function api() {
  const key = config.tumblr && config.tumblr.key;
  if (key)
    return {
      size: v2.PAGE,
      url: (host, start) => v2.url(host, key, start),
      read: v2.readPage,
    };
  return {
    size: PAGE,
    url: (host, start) =>
      `https://${host}/api/read/json?num=${PAGE}&start=${start}`,
    read: parse.readPage,
  };
}

async function page(source, host, start) {
  const url = source.url(host, start);
  let data;
  try {
    ({ data } = await download(url, {
      kind: "text",
      maxBytes: 8 * 1024 * 1024,
      timeout: 20000,
    }));
  } catch (e) {
    if (lifecycle.current() && lifecycle.current().signal.aborted) throw e;
    // What Tumblr (or the network) said, in the log and the message
    const reason = e.status ? `Tumblr answered ${e.status}` : e.message;
    console.error("Import: Tumblr", host, "start=" + start, reason);
    throw new Error(
      `Blot couldn't read ${host} from Tumblr (${reason}). Check the address, and that the blog is public.`,
      { cause: e }
    );
  }
  return source.read(data.toString("utf8"));
}

// Options: { host } (parse.parseBlog), { reblogs } to import reblogs too
async function main(outputDirectory, status, { host, reblogs = false } = {}) {
  await fs.emptyDir(outputDirectory);
  status("Reading " + host);

  const source = api();
  const first = await page(source, host, 0);
  const total = Math.min(first.total, MAX_POSTS);
  const posts = first.posts;

  for (let start = posts.length; start < total; start += source.size) {
    lifecycle.check();
    status(
      `Reading posts ${start + 1} to ${Math.min(start + source.size, total)} of ${total}` +
        // The API lists the newest first, so a bigger blog loses its oldest
        (first.total > total ? ` (the latest ${total} of ${first.total})` : "")
    );
    const next = await page(source, host, start);
    if (!next.posts.length) break;
    posts.push(...next.posts);
  }

  const entries = posts
    .filter((post) => reblogs || !parse.isReblog(post))
    .map(parse.toEntry)
    .filter((entry) => entry.html.trim());

  if (!entries.length)
    throw new Error(
      reblogs
        ? "No posts found on this Tumblr blog."
        : "No posts of your own found on this Tumblr blog. To import your reblogs, tick Include reblogs."
    );

  return importEntries(entries, outputDirectory, status, {
    audio: true,
    // Its images at the largest size Tumblr lists, read in the sandbox
    prepare: async (entry) =>
      Object.assign(entry, {
        html: (await htmlAssets.read("tumblr-post", entry.html)).html,
      }),
  });
}

module.exports = main;
module.exports.parse = parse;
module.exports.MAX_POSTS = MAX_POSTS;
