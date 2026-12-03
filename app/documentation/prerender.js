// Builds the public site's pages ahead (#2262): each page that needs nothing
// from the request or from Redis is rendered once, when the image is built,
// and ./prerendered.js serves the file. The openresty disk cache stays in
// front, so this spares the render on each cache fill after a deploy, and
// Node's CPU.
//
// The pages are found by crawling: from the homepage and the sitemap,
// every link to a page under this site, less the routes that depend on the
// request or on Redis (DYNAMIC). Each is rendered by the documentation's
// own router, in an app set up as the site is (site/views.js), so a page
// built ahead is the page the site would have rendered then.
//
// The image is built without knowing the host it will serve. The pages are
// rendered in a child process whose host and IP are placeholders
// (SENTINEL), which ./prerendered.js swaps for the running config's.
//
//   node app/documentation/prerender.js    build the pages (the build does
//                                          this outside development)
const { join } = require("path");
const { spawn } = require("child_process");
const fs = require("fs-extra");

// Stand-ins for the host and IP, in the child's config. .invalid and the
// TEST-NET-2 range can't occur in a real page.
const SENTINEL = {
  host: "prerender.blot-build.invalid",
  ip: "198.51.100.254",
};

const DIRECTORY = "prerendered";
const MANIFEST = "manifest.json";

// Routes that depend on the request or on Redis: never built ahead
const DYNAMIC = [
  // The featured people under the hero and on People: rendered from
  // data/featured/featured.json, which featured/check.js filters at boot and
  // daily to drop sites that have left Blot. The image only has the
  // unfiltered seed.
  /^\/$/,
  /^\/discover\/people(\/|$)/,
  /^\/discover$/, // the feed, from Redis
  /^\/questions(\/|$)/, // posts from Redis, a CSRF token
  /^\/templates\/search(\/|$)/, // the query
  /^\/updates\/./, // the sign-up and cancel forms and links
  /^\/sites(\/|$)/,
  /^\/clients(\/|$)/,
  /^\/dashboard(\/|$)/,
  /^\/(stripe|paypal)-webhook(\/|$)/,
  /^\/cdn(\/|$)/,
];

const isDynamic = (path) => DYNAMIC.some((pattern) => pattern.test(path));

// A link's path, if it's to a page of this site worth building
function pageOf(href) {
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  let path = href.split("#")[0];
  if (path.includes("?")) return null;
  try {
    path = decodeURI(path);
  } catch (e) {
    return null;
  }
  if (path.length > 1) path = path.replace(/\/+$/, "");
  // A file (/favicon.ico, /images/...), not a page
  if (/\.[a-z0-9]+$/i.test(path.split("/").pop())) return null;
  if (path.includes("{{") || isDynamic(path)) return null;
  return path;
}

// The file a page is written to, under the prerendered directory
const fileOf = (path) =>
  path === "/" ? "index.html" : path.slice(1) + "/index.html";

// In the child: render every page through the router and write it out
async function crawl() {
  const config = require("config");
  const Express = require("express");
  const configureViews = require("site/views");
  const documentation = require("documentation");

  const app = Express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.set("query parser", "extended");
  configureViews(app);
  app.use(documentation);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const origin = "http://127.0.0.1:" + server.address().port;

  const destination = join(config.views_directory, DIRECTORY);
  await fs.emptyDir(destination);

  const queue = ["/"];
  const seen = new Set(queue);
  const pages = {};
  const skipped = {};

  const add = (path) => {
    if (path && !seen.has(path)) {
      seen.add(path);
      queue.push(path);
    }
  };

  // The sitemap's pages, in case one isn't linked
  try {
    const sitemap = await (await fetch(origin + "/sitemap.xml")).text();
    for (const [, url] of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g))
      add(pageOf(new URL(url).pathname));
  } catch (e) {
    console.error("Prerender: could not read the sitemap", e.message);
  }

  while (queue.length) {
    const path = queue.shift();
    let response;

    try {
      response = await fetch(origin + encodeURI(path), { redirect: "manual" });
    } catch (e) {
      skipped[path] = e.message;
      continue;
    }

    const type = response.headers.get("content-type") || "";

    if (response.status !== 200 || !type.startsWith("text/html")) {
      skipped[path] = response.status + " " + type;
      await response.arrayBuffer();
      continue;
    }

    const html = await response.text();

    for (const [, href] of html.matchAll(/\shref="([^"]+)"/g))
      add(pageOf(href));

    // The crawl starts at the homepage for its links, but the homepage
    // itself is rendered as it is asked for (DYNAMIC)
    if (isDynamic(path)) continue;

    const file = fileOf(path);
    await fs.outputFile(join(destination, file), html);
    pages[path] = file;
  }

  await fs.outputJson(join(destination, MANIFEST), {
    sentinel: SENTINEL,
    builtAt: new Date().toISOString(),
    pages,
  });

  server.close();

  return { pages: Object.keys(pages).length, skipped };
}

// In the build: run crawl() in a child whose config has the placeholders
function prerender() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, "--child"], {
      env: {
        ...process.env,
        BLOT_HOST: SENTINEL.host,
        BLOT_IP: SENTINEL.ip,
        BLOT_PROTOCOL: "https",
      },
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error("Prerender exited with code " + code))
    );
  });
}

module.exports = prerender;
module.exports.SENTINEL = SENTINEL;
module.exports.DIRECTORY = DIRECTORY;
module.exports.MANIFEST = MANIFEST;
module.exports.pageOf = pageOf;
module.exports.fileOf = fileOf;

// The exports above first: the child's router requires ./prerendered,
// which reads them from this module
if (require.main === module) {
  if (process.argv.includes("--child")) {
    crawl()
      .then(({ pages, skipped }) => {
        console.log("Prerendered", pages, "pages");
        for (const [path, why] of Object.entries(skipped))
          console.log("Prerender: left", path, "to the server:", why);
        // The router's modules hold connections open (Redis)
        process.exit(0);
      })
      .catch((err) => {
        console.error(err);
        process.exit(1);
      });
  } else {
    prerender().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  }
}
