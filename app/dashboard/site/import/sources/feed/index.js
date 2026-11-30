const fs = require("fs-extra");
const download = require("dashboard/site/import/helper/download");
const importEntries = require("dashboard/site/import/helper/import_entries");
const readZip = require("dashboard/site/import/helper/read_zip");
const htmlAssets = require("dashboard/site/import/helper/html_assets");
const parse = require("./parse");

// Where a Micro.blog archive keeps its feed
const ARCHIVE_FEEDS = ["feed.json", "feed.xml"];

// The most the sandbox fetch job reads as text (TEXT_MAX_BYTES)
const MAX_FEED_BYTES = 8 * 1024 * 1024;

// The feed's address, from what was typed: "example.com/feed" or a full URL
function parseFeedURL(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
  } catch (e) {
    throw new Error(
      "Please enter the address of a feed, like example.com/feed",
      {
        cause: e,
      }
    );
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname.includes("."))
    throw new Error(
      "Please enter the address of a feed, like example.com/feed"
    );
  return url.href;
}

// Options: { feedURL } to fetch the feed, or { file } with the path of an
// uploaded one, and { archive } when that is a Micro.blog archive
// A Micro.blog archive (.bar) is a zip with the blog's whole feed in it
async function feedFromArchive(file) {
  const files = await readZip(file, { only: ARCHIVE_FEEDS });
  const name = ARCHIVE_FEEDS.find((each) => files.has(each));
  if (!name)
    throw new Error(
      "This archive has no feed.json. Upload the .bar file Micro.blog exported."
    );
  return files.get(name).toString("utf8");
}

async function main(outputDirectory, status, { feedURL, file, archive } = {}) {
  await fs.emptyDir(outputDirectory);

  let source;
  if (file) {
    status("Reading feed");
    source = archive
      ? await feedFromArchive(file)
      : await fs.readFile(file, "utf8");
  } else {
    status("Downloading feed");
    try {
      const { data } = await download(feedURL, {
        kind: "text",
        maxBytes: MAX_FEED_BYTES,
        timeout: 30000,
      });
      source = data.toString("utf8");
    } catch (e) {
      throw new Error(
        "Blot couldn't download the feed. Check the address, or upload the feed file.",
        { cause: e }
      );
    }
  }

  const feed = await parse(source);

  if (!feed.entries.length)
    throw new Error("No posts with any writing found in this feed.");

  // Feeds often link to a site's images by their path ("/uploads/a.jpg")
  for (const entry of feed.entries) {
    const base = entry.link || feed.site;
    if (base) entry.html = await htmlAssets.resolve(entry.html, base);
  }

  return importEntries(feed.entries, outputDirectory, status, { audio: true });
}

module.exports = main;
module.exports.parse = parse;
module.exports.parseFeedURL = parseFeedURL;
