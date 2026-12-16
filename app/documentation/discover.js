const fs = require("fs-extra");
const config = require("../config");
const { LRUCache } = require("lru-cache");
const Discover = require("../models/discover");
const { formatDate } = require("../models/discover/list");
const mix = require("./featured/mix");

// In development, blot.im/discover's newest posts, copied by
// scripts/discover/snapshot.js into data/discover-snapshot.json, stand in
// for the local database's, which references blogs that only exist on
// production. Delete the file to see the local posts again.
const SNAPSHOT = config.data_directory + "/discover-snapshot.json";

async function snapshot() {
  if (config.environment !== "development") return null;
  const posts = await fs.readJson(SNAPSHOT).catch(() => null);
  if (!posts) return null;
  for (const post of posts)
    post.date = post.datetime ? formatDate(Date.parse(post.datetime)) : "";
  return { posts, next: "" };
}

// blot.im/discover (#2639): the posts the maintainer has added, newest
// first, in the documentation's layout: the title in the left sidebar, the
// posts in the column, and a random few of the featured sites
// (featured/sites.txt) on the right where the documentation puts On this
// page. Runs after
// ./featured, which puts the featured sites in res.locals.featured.
//
// ?before=<cursor> renders the next page. The page's script fetches it and
// moves its cards into the grid, so there is one card template, not two.

const YEAR = 365.25 * 24 * 60 * 60 * 1000;

// "Joined Blot 7 years ago", or "Joined Blot this year" within the first
// year, from a site's tenure (ms), or "" if unknown. The People
// page says the same (featured/build.js, tenure_label)
function yearsOnBlot(tenure) {
  if (!(tenure > 0)) return "";
  const years = Math.floor(tenure / YEAR);
  if (years < 1) return "Joined Blot this year";
  return "Joined Blot " + years + (years === 1 ? " year" : " years") + " ago";
}

// What the popover shown on hovering a name or avatar needs: a featured
// site's details from sites.txt in place of the blog's own, but never in
// place of a profile the maintainer set (site.custom, models/discover/profile)
function popover(site, featured) {
  const custom = site.custom || {};

  return {
    name: custom.name ? site.name : (featured && featured.name) || site.name,
    address: (site.host || "").replace(/^www\./, ""),
    url: site.url,
    featuredImage: featured && !custom.avatar ? featured.image : "",
    avatar: site.avatar || "",
    initial: site.initial || "",
    bio: custom.bio ? site.bio : featured ? featured.bio : "",
    // A featured site's tenure from featured.json, or for any other site
    // its owner's, which models/discover/list.js reads with the post
    years: yearsOnBlot((featured && featured.tenure) || site.tenure),
  };
}

// Gives each card the name and avatar of a featured site from sites.txt, the
// popover and its photos' shapes. Also used by the confirm page's preview (dashboard/discover).
function decorate(posts, featuredSites) {
  const byHost = new Map();
  for (const site of featuredSites || [])
    byHost.set(site.host.replace(/^www\./, ""), site);

  for (const post of posts) {
    const match =
      post.site.host && byHost.get(post.site.host.replace(/^www\./, ""));

    const custom = post.site.custom || {};

    if (match) {
      if (!custom.name) post.site.name = match.name;
      if (!custom.avatar) post.site.featuredImage = match.image;
    }

    post.popover = popover(post.site, match);

    // Each photo's share of the row (partials/discover-card.html): its
    // width over its height, so the photos in a row are the same height
    for (const photo of post.photos || [])
      photo.grow =
        photo.width > 0 && photo.height > 0
          ? Math.round((photo.width / photo.height) * 1000) / 1000
          : 1;

    // How wide each photo shows, for its srcset: its share of the column,
    // which is the window less its margins on a phone and at most half the
    // window above that (css/discover.css). A screenshot is 70% of its card
    const total = (post.photos || []).reduce((sum, p) => sum + p.grow, 0);
    for (const photo of post.photos || []) {
      // A stacked card's photos are each the column's width
      const share = post.screenshot
        ? 0.7
        : post.stacked || !total
          ? 1
          : photo.grow / total;
      photo.sizes =
        `(max-width: 768px) calc((100vw - 40px) * ${share.toFixed(2)}), ` +
        `${Math.ceil(share * 50)}vw`;
    }
  }

  return posts;
}

// Consecutive posts from one site read as one block: the site's name shows
// on the first (sameSite marks the others), and each post but the last
// drops its hairline (discover-continues)
function group(posts) {
  const host = (post) => post && post.site && post.site.host;

  posts.forEach((post, i) => {
    post.sameSite = i > 0 && host(posts[i - 1]) === host(post);
    const continues = host(posts[i + 1]) === host(post);
    // A plain value for the card's class attribute (partials/discover-card)
    post.groupClass = [
      post.sameSite ? "discover-same-site" : "",
      continues ? "discover-continues" : "",
    ]
      .filter(Boolean)
      .join(" ");
  });

  return posts;
}

// How many people the sidebar shows. Every featured person comes with the
// page and js/people-pick.js shows a random few each time it's loaded: the
// proxy keeps the homepage until the next deploy and this file keeps
// Discover for a minute, so a pick made here would hardly change
const PEOPLE = 12;

// Every featured site that is on Discover, the first few shown and the
// rest hidden until js/people-pick.js picks, each with the popover shown
// on hovering them (partials/discover-people-items.html): on Discover and
// in the strip under the homepage's hero (./home.js)
// A site that has turned Discover off is left out: featured.json records
// it (inDiscover), as featured/build.js found it when the maintainer last
// ran npm run featured, so no request reads Redis for it.
async function people(featured, count, lead) {
  const sites = (featured && featured.sites) || [];
  // In a random order taking from the two groups in turn (./featured/mix.js),
  // so without JavaScript the few shown still change with each rendering,
  // hold the groups in equal numbers and show each bio once if they can,
  // then the few shown in a random order of their own
  return mix
    .shuffleFirst(
      mix(
        sites.filter((site) => site.inDiscover !== false),
        (site) => site.group,
        lead,
        (site) => site.bio
      ),
      count
    )
    .map((site, i) => ({
      ...site,
      // A string, so group 0 shows as "0" in data-group
      // (partials/discover-people-items.html)
      group: site.group === 1 ? "1" : "0",
      hidden: i >= count,
      popover: popover(
        { name: site.name, host: site.host, url: site.link },
        site
      ),
    }));
}

// Each page of the feed (the first, and each ?before=) is rendered once a
// minute at most, in this process: the proxy doesn't cache /discover, as
// the maintainer's additions should show soon, but each render read Redis
// for every post. Only the cursor is part of the key, so other query
// strings can't fill the cache.
const PAGE_TTL = 60 * 1000;
const pages = new LRUCache({ max: 200, ttl: PAGE_TTL });

async function page(req, res, next) {
  const before = typeof req.query.before === "string" ? req.query.before : "";
  const cached = pages.get(before);

  if (cached !== undefined) return res.send(cached);

  try {
    // In development the first page may be the snapshot (above); it is
    // kept for the minute too, which is harmless as the file rarely changes
    const { posts, next: more } =
      (!before && (await snapshot())) || (await Discover.list({ before }));

    const featured = res.locals.featured || { sites: [] };

    res.locals.title = "Discover";
    res.locals.description = "Recent posts from sites made with Blot.";
    res.locals.fullWidth = true;
    // As wide as the homepage (css/home.css), so the documentation's layout
    // inside it has the documentation's gutters
    res.locals.mainClass = "home-content";
    decorate(posts, featured.sites);

    // Each person with the popover the feed shows on hovering a name
    // (partials/discover-popover.html)
    const sites = await people(featured, PEOPLE);

    res.locals.discover = {
      posts: group(posts),
      next: more ? "/discover?before=" + more : "",
      sites,
      peopleCount: PEOPLE,
    };

    res.render("discover", (err, html) => {
      if (err) return next(err);
      pages.set(before, html);
      res.send(html);
    });
  } catch (err) {
    next(err);
  }
}

module.exports = page;
module.exports.decorate = decorate;
module.exports.people = people;
