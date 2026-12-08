// Puts the site's pages and the versioned files they use into replicated
// storage (#3259), so a location that doesn't hold a page fetches it from the
// nearest storage region (~100 ms) instead of from us (~700 ms from far
// away).
//
// Pages are found by crawling the origin-only host from the home page, which
// renders them exactly as the CDN would receive them. Each page is uploaded
// only when its hash changed since the last run, and a page the crawl no
// longer finds is deleted, so storage never brings back a deleted post.
// Versioned files (/_cdn/...) never change at a path, so each is uploaded
// once.
const crypto = require("crypto");
const https = require("https");
const config = require("config");
const client = require("models/client");
const storage = require("./storage");

const PREFIX = "/_cdn/";
const MAX_PAGES = 2000;
// Larger pages and files stay with the fallback, so staging holds a few
// files in memory at once and never a whole video
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
// Pages whose answer depends on the query string: the stored-pages rule
// leaves these to us (rules.js), so they are never stored
const DYNAMIC = /^\/search(\/|$)/;
const CONCURRENCY = 6;
const TIMEOUT_MS = 20000;
const USER_AGENT = "Blot CDN prototype";
const LOOPBACK = "127.0.0.1";
// Types the crawl stores; anything else is left to the fallback
const STORED =
  /^(text\/html|application\/rss\+xml|application\/xml|text\/xml|text\/plain|application\/atom\+xml)/;
const WARM_POSTS = 5;
const SEEDS = ["/", "/feed.rss", "/sitemap.xml", "/robots.txt"];

const keys = {
  pages: (blogID) => `blog:${blogID}:cdnSpike:stored`,
  assets: (blogID) => `blog:${blogID}:cdnSpike:assets`,
};

const sha = (buffer) => crypto.createHash("sha1").update(buffer).digest("hex");

// The file in storage a page's path is served from
function storagePath(pathname) {
  const decoded = pathname
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch (e) {
        return segment;
      }
    })
    .join("/");
  if (decoded.endsWith("/")) return decoded.slice(1) + "index.html";
  return decoded.slice(1);
}

async function pool(items, worker) {
  const queue = items.slice();
  const runners = Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) await worker(queue.shift());
  });
  await Promise.all(runners);
}

// Reads at most limit bytes: a larger response comes back with tooBig set
// and no body, and is left to the fallback. With loopback, the request goes
// to the proxy on this host (the units run on its network) instead of to
// our public address: the host's own address isn't exempt from fail2ban,
// so a crawl through it can get it banned. Host, SNI and the certificate
// check stay those of the URL.
function get(url, limit, { loopback = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "identity" },
        timeout: TIMEOUT_MS,
        lookup: loopback ? toLoopback : undefined,
      },
      (res) => {
        const result = {
          status: res.statusCode,
          type: res.headers["content-type"] || "",
          body: null,
          tooBig: false,
        };
        const length = parseInt(res.headers["content-length"] || "0", 10);
        if (length > limit) {
          res.destroy();
          result.tooBig = true;
          return resolve(result);
        }
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > limit) {
            res.destroy();
            result.tooBig = true;
            return resolve(result);
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (result.tooBig) return;
          result.body = Buffer.concat(chunks);
          resolve(result);
        });
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("ETIMEDOUT")));
    req.on("error", reject);
  });
}

function toLoopback(hostname, options, callback) {
  if (options && options.all)
    callback(null, [{ address: LOOPBACK, family: 4 }]);
  else callback(null, LOOPBACK, 4);
}

// Same-site paths a page links to, and the versioned files it uses
function links(html, pageURL, hosts) {
  const pages = [];
  const assets = [];
  const attr = /\b(href|src|srcset|content)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = attr.exec(html))) {
    const name = match[1].toLowerCase();
    const value = match[2].trim();
    // Meta tags hold dates, names and the like in content: follow only a
    // URL (og:image, og:url), never resolve one of those against the page
    if (name === "content" && !/^(https?:\/\/|\/)/i.test(value)) continue;
    const candidates = name === "srcset" ? value.split(",") : [value];
    for (const candidate of candidates) {
      const raw = candidate.trim().split(/\s+/)[0];
      if (!raw || raw.startsWith("data:") || raw.startsWith("mailto:"))
        continue;
      let url;
      try {
        url = new URL(raw, pageURL);
      } catch (e) {
        continue;
      }
      if (!hosts.includes(url.host)) continue;
      // A file versioned by its query string (?version=) would share one
      // storage object across versions, so it stays on the CDN host
      if (url.pathname.startsWith(PREFIX)) {
        if (!url.search) assets.push(url.pathname);
      } else if (!url.search && !DYNAMIC.test(url.pathname))
        pages.push(url.pathname);
    }
  }
  return { pages, assets };
}

// Calls onPage(path, body) for each page as it arrives and keeps only its
// hash, so memory doesn't grow with the size of the site
async function crawl(originHost, publicHost, onPage) {
  const base = "https://" + originHost;
  const hosts = [originHost, publicHost];
  const seen = new Set(SEEDS);
  const queue = SEEDS.slice();
  const pages = new Map();
  const assets = new Set();
  let home = 0;
  let homeError = null;
  let homeLinks = [];

  while (queue.length && seen.size <= MAX_PAGES) {
    const batch = queue.splice(0, CONCURRENCY * 4);
    await pool(batch, async (path) => {
      let res;
      try {
        res = await get(base + path, MAX_BYTES, { loopback: true });
      } catch (err) {
        // One retry, for a connection dropped or refused in passing
        try {
          res = await get(base + path, MAX_BYTES, { loopback: true });
        } catch (again) {
          const code = again.cause?.code || again.name || again.message;
          if (path === "/") homeError = code;
          console.error("[cdn-spike] crawl", base + path, code);
          return;
        }
      }
      if (path === "/") home = res.status;
      if (res.status !== 200 || res.tooBig) return;
      if (!STORED.test(res.type)) return;
      pages.set(path, sha(res.body));
      await onPage(path, res.body);
      if (!res.type.startsWith("text/html")) return;
      const found = links(res.body.toString("utf8"), base + path, hosts);
      if (path === "/") homeLinks = found.pages;
      for (const asset of found.assets) assets.add(asset);
      for (const page of found.pages) {
        if (seen.has(page) || seen.size > MAX_PAGES) continue;
        seen.add(page);
        queue.push(page);
      }
    });
  }

  return { pages, assets, home, homeError, homeLinks };
}

async function stage(blogID, originHost, publicHost, storageName) {
  const started = Date.now();
  const stored = await client.hGetAll(keys.pages(blogID));
  const result = { pages: 0, uploaded: 0, deleted: 0, assets: 0 };

  // Uploaded as the crawl finds them; the hashes are recorded only once the
  // crawl has succeeded, below
  const changed = new Map();
  const { pages, assets, home, homeError, homeLinks } = await crawl(
    originHost,
    publicHost,
    async (path, body) => {
      const hash = sha(body);
      if (stored[path] === hash) return;
      await storage.put(storageName, storagePath(path), body);
      changed.set(path, hash);
    }
  );
  result.pages = pages.size;

  // What to warm: the home page, the feed and the newest posts, in the
  // order the home page lists them
  const newest = [];
  for (const path of homeLinks) {
    if (newest.length === WARM_POSTS) break;
    if (newest.includes(path) || path === "/") continue;
    if (/^\/(page|tagged|search|archives)(\/|$)/.test(path)) continue;
    if (pages.has(path)) newest.push(path);
  }
  result.warm = ["/", "/feed.rss", ...newest].filter((p) => pages.has(p));
  result.homeHash = pages.get("/") || null;

  // A crawl that failed part-way must not delete what it didn't reach
  if (home !== 200)
    throw new Error(
      homeError
        ? `home page failed: ${homeError}`
        : `home page answered ${home}`
    );
  const previous = Object.keys(stored).length;
  const safeToDelete = pages.size >= previous / 2;

  for (const [path, hash] of changed) {
    await client.hSet(keys.pages(blogID), path, hash);
    result.uploaded++;
  }

  // Storage would keep serving pages the crawl missed, deleted posts
  // included, so a crawl this short leaves storage out of use
  if (!safeToDelete)
    throw new Error(
      `crawl found ${pages.size} of ${previous} stored pages; not deleting`
    );

  const gone = Object.keys(stored).filter((path) => !pages.has(path));
  await pool(gone, async (path) => {
    await storage.remove(storageName, storagePath(path));
    await client.hDel(keys.pages(blogID), path);
    result.deleted++;
  });

  const known = new Set(await client.sMembers(keys.assets(blogID)));
  const fresh = [...assets].filter((path) => !known.has(path));
  await pool(fresh, async (path) => {
    let res;
    try {
      res = await get(
        config.cdn.origin + "/" + path.slice(PREFIX.length),
        MAX_FILE_BYTES
      );
    } catch (err) {
      return;
    }
    // A file left out of storage is fetched from the CDN host by the zone's
    // script, and staged again next run
    if (res.status !== 200 || res.tooBig) return;
    await storage.put(storageName, storagePath(path), res.body);
    await client.sAdd(keys.assets(blogID), path);
    result.assets++;
  });

  result.seconds = +((Date.now() - started) / 1000).toFixed(1);
  return result;
}

module.exports = { stage, storagePath, links, PREFIX, keys };
