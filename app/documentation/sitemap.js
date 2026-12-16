// sitemap.xml: every public page. The pages built ahead (./prerender.js)
// are every page linked from the site, so their manifest lists them; the
// pages rendered on request are added here, the questions with the time of
// their last reply, the rest with the date their source last changed
// (./page-dates.js). Without a manifest (in development) the seed below
// stands in for the built pages.
const config = require("../config");
const { manifestPages } = require("./prerendered");
const { lastmod } = require("./page-dates");

// The pages ./prerender.js starts its crawl from, besides the homepage, in
// case one isn't linked
const SEED = [
  "/templates",
  "/pricing",
  "/how",
  "/how/files",
  "/how/metadata",
  "/how/math",
  "/how/sync",
  "/how/sub-folders",
  "/how/configure",
  "/how/configure/import",
  "/how/configure/domain",
  "/how/tools",
  "/developers",
  "/developers/get-started",
  "/developers/reference",
  "/about",
  "/updates",
  "/about/source-code",
  "/contact",
  "/privacy",
  "/terms",
];

// Rendered on request, so never in the manifest
const DYNAMIC = ["/", "/discover", "/discover/people", "/questions"];

// Lists that change without their view changing (recent changes, featured
// sites, questions), so no single file dates them
const CHANGES_DAILY = DYNAMIC.concat("/updates");

// Pages that are public but not worth a search result
const LEFT_OUT = [/^\/templates\/search(\/|$)/, /^\/sites(\/|$)/];

const url = (path) => config.protocol + config.host + path;

async function questions() {
  const client = require("../models/client");
  const keys = require("../models/question/keys");
  // Every question, by the time of its last reply (a reply's own id never
  // appears here: its parent's does)
  const list = await client.zRangeWithScores(keys.by_last_reply, 0, -1, {
    REV: true,
  });
  return list.map(({ value, score }) => ({
    url: url("/questions/" + value),
    lastmod: new Date(score).toISOString().slice(0, 10),
  }));
}

module.exports = async function (req, res, next) {
  try {
    const paths = new Set(DYNAMIC.concat(manifestPages() || SEED));
    const urls = [...paths]
      .filter((path) => !LEFT_OUT.some((pattern) => pattern.test(path)))
      .sort()
      .map((path) => ({
        url: url(path),
        lastmod: CHANGES_DAILY.includes(path) ? null : lastmod(path),
      }))
      .concat(await questions());

    res.locals.layout = "sitemap.html";
    res.locals.urls = urls;
    res.setHeader("Content-Type", "text/xml");
    res.render("sitemap");
  } catch (err) {
    next(err);
  }
};

module.exports.SEED = SEED;
