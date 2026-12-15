// Development only: copies the newest posts on blot.im/discover into
// data/discover-snapshot.json, which the local Discover page shows in place
// of the local database's (app/documentation/discover.js), so the page can
// be worked on with real posts, photos and screenshots. Reads only the
// public page; images stay on cdn.blot.im.
//
//   node scripts/discover/snapshot.js [count]    (default 20)
//
// Delete the file to go back to the local database's posts.

const fs = require("fs-extra");
const path = require("path");
const cheerio = require("cheerio");

const SOURCE = "https://blot.im/discover";
const OUTPUT = path.join(__dirname, "../../data/discover-snapshot.json");

const absolute = (href) => (href ? new URL(href, SOURCE).href : "");

function parse(html) {
  const $ = cheerio.load(html);
  const posts = [];

  $("li.discover-card").each((i, li) => {
    const card = $(li);
    const avatar = card.find("img.discover-avatar").first().attr("src") || "";
    const name = card.find(".discover-name").first().text().trim();
    const siteURL = absolute(card.find(".discover-name").first().attr("href"));
    const date = card.find(".discover-date");
    const screenshot = card.find(".discover-screenshot").length > 0;
    const textLink = card.find(".discover-text");
    const text = textLink
      .find(".discover-text-clip p")
      .map((j, p) => $(p).text().trim())
      .get();
    const title =
      card.find(".discover-title").text().trim() ||
      card.find(".discover-link-title").text().trim() ||
      (textLink.length && !screenshot ? text[0] : "") ||
      "";
    const ownText = textLink.length > 0 && !card.find(".discover-title").length;
    const photos = card
      .find(screenshot ? ".discover-screenshot img" : ".discover-track img")
      .map((j, img) => ({
        src: absolute($(img).attr("src")),
        width: Number($(img).attr("width")) || 1200,
        height: Number($(img).attr("height")) || 800,
        first: j === 0,
      }))
      .get();
    const url = absolute(
      card.find(".discover-date").attr("href") ||
        card
          .find(
            ".discover-screenshot, .discover-link-card, .discover-title, .discover-text"
          )
          .first()
          .attr("href")
    );
    const host = siteURL ? new URL(siteURL).host : "";

    posts.push({
      id: "snapshot-" + i,
      screenshot,
      url,
      title,
      excerpt: card.find(".discover-excerpt").text().trim(),
      ownText: screenshot ? false : ownText && !title,
      text: screenshot || ownText ? text : text.slice(title ? 1 : 0),
      date: date.find("time").text().trim(),
      datetime: date.find("time").attr("datetime") || "",
      photos,
      site: {
        url: siteURL,
        host,
        address: host.replace(/^www\./, ""),
        name,
        avatar: absolute(avatar),
        initial: name.charAt(0).toUpperCase(),
      },
    });
  });

  return posts;
}

async function main() {
  const count = Number(process.argv[2]) || 20;
  const posts = [];
  let url = SOURCE;

  while (url && posts.length < count) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    const html = await response.text();
    posts.push(...parse(html));
    const more = cheerio
      .load(html)('a[href^="/discover?before="]')
      .attr("href");
    url = more ? absolute(more) : "";
  }

  await fs.outputJson(OUTPUT, posts.slice(0, count), { spaces: 2 });
  console.log(`Wrote ${Math.min(count, posts.length)} posts to ${OUTPUT}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { parse, OUTPUT };
