// Fills the site's storage cache with its pages right after a run's full
// purge (#3259), so a location that doesn't hold a page gets it from the
// nearest storage region (~50 ms) instead of from us (~700 ms from far
// away).
//
// The zone's storage cache (the CDN's replicated "perma-cache") keeps each
// cached file in a folder for the zone's cache version, and every full purge
// moves it to a new, empty one. So a run waits for the purge's new version,
// uploads every page into that folder while the bypass rule still sends
// readers to us, and deletes the old folders once the bypass is off. No
// storage region can serve a page from before the purge, so there is no
// replication to wait for. A page staging misses (pagination past the
// crawl's limit, a view only a query string reaches) is fetched from us on
// its first request and kept by the storage cache in the same way.
//
// The folder layout isn't documented. If the CDN changes it, staged pages
// are simply never found and every page comes from us once per location:
// slower, never wrong.
//
// Pages are found by crawling the origin-only host from the home page, which
// renders them exactly as the CDN would receive them.
const crypto = require("crypto");
const https = require("https");
const storage = require("./storage");

const PREFIX = "/_cdn/";
const ROOT = "__bcdn_perma_cache__/";
const MAX_PAGES = 2000;
// Larger pages stay with the storage cache's own fetch, so staging holds a
// few pages in memory at once
const MAX_BYTES = 2 * 1024 * 1024;
// Pages whose answer depends on the query string: the dynamic rule keeps
// them out of the storage cache (rules.js), so they are never stored
const DYNAMIC = /^\/search(\/|$)/;
const CONCURRENCY = 6;
const TIMEOUT_MS = 20000;
const USER_AGENT = "Blot CDN prototype";
const LOOPBACK = "127.0.0.1";
// Types the crawl stores; anything else is left to the storage cache
const STORED =
  /^(text\/html|application\/rss\+xml|application\/xml|text\/xml|text\/plain|application\/atom\+xml)/;
const WARM_POSTS = 5;
// Files the warmed pages link to that are warmed too, at most
const WARM_FILES = 20;
const SEEDS = ["/", "/feed.rss", "/sitemap.xml", "/robots.txt"];

// Left by the design with a storage origin; setup.js deletes them
const keys = {
  pages: (blogID) => `blog:${blogID}:cdnSpike:stored`,
  assets: (blogID) => `blog:${blogID}:cdnSpike:assets`,
};

const sha = (buffer) => crypto.createHash("sha1").update(buffer).digest("hex");

function decode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch (e) {
    return segment;
  }
}

// The zone's folder for a cache version
function folder(zoneName, version) {
  return `${ROOT}pullzone__${zoneName}__${version}/`;
}

// The file in the storage cache a page's path is served from: each segment
// decoded, the last wrapped in "___" and holding "___file___", so "/" is
// "_______/___file___" and "/page/2" is "page/___2___/___file___". The cache
// seems to fold case and drop a trailing slash, so a path where that could
// pick another page's file returns null and is left to the cache itself.
function cachePath(pathname) {
  const segments = pathname.split("/").slice(1).map(decode);
  if (segments.length > 1 && segments[segments.length - 1] === "") return null;
  if (segments.some((s) => s !== s.toLowerCase())) return null;
  const last = segments.pop() || "_";
  return [...segments, `___${last}___`, "___file___"].join("/");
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

// Calls onPage(path, body, type) for each page as it arrives and keeps only
// its hash, so memory doesn't grow with the size of the site
async function crawl(originHost, publicHost, onPage) {
  const base = "https://" + originHost;
  const hosts = [originHost, publicHost];
  const seen = new Set(SEEDS);
  const queue = SEEDS.slice();
  const pages = new Map();
  const files = new Map();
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
      await onPage(path, res.body, res.type);
      if (!res.type.startsWith("text/html")) return;
      const found = links(res.body.toString("utf8"), base + path, hosts);
      if (path === "/") homeLinks = found.pages;
      files.set(path, [...new Set(found.assets)]);
      for (const page of found.pages) {
        if (seen.has(page) || seen.size > MAX_PAGES) continue;
        seen.add(page);
        queue.push(page);
      }
    });
  }

  return { pages, files, home, homeError, homeLinks };
}

// zone is { name, version, storage }: the pull zone's name and its cache
// version since the purge, and the storage zone behind its storage cache
async function stage(originHost, publicHost, zone) {
  const started = Date.now();
  const into = folder(zone.name, zone.version);
  const result = { pages: 0, uploaded: 0 };

  const { pages, files, home, homeError, homeLinks } = await crawl(
    originHost,
    publicHost,
    async (path, body, type) => {
      const file = cachePath(path);
      if (!file) return;
      await storage.put(zone.storage, into + file, body, type);
      result.uploaded++;
    }
  );
  result.pages = pages.size;

  if (home !== 200)
    throw new Error(
      homeError
        ? `home page failed: ${homeError}`
        : `home page answered ${home}`
    );

  // What to warm: the home page, the feed and the newest posts, in the
  // order the home page lists them, then the files those pages use
  const newest = [];
  for (const path of homeLinks) {
    if (newest.length === WARM_POSTS) break;
    if (newest.includes(path) || path === "/") continue;
    if (/^\/(page|tagged|search|archives)(\/|$)/.test(path)) continue;
    if (pages.has(path)) newest.push(path);
  }
  const warmPages = ["/", "/feed.rss", ...newest].filter((p) => pages.has(p));
  const warmFiles = new Set();
  for (const path of warmPages)
    for (const file of files.get(path) || [])
      if (warmFiles.size < WARM_FILES) warmFiles.add(file);
  result.warm = [...warmPages, ...warmFiles];
  result.homeHash = pages.get("/") || null;

  result.seconds = +((Date.now() - started) / 1000).toFixed(1);
  return result;
}

// Deletes the zone's folders for earlier cache versions. Resolves with how
// many it deleted.
async function prune(zone) {
  const keep = folder(zone.name, zone.version).slice(ROOT.length, -1);
  const prefix = `pullzone__${zone.name}__`;
  let deleted = 0;
  for (const entry of await storage.list(zone.storage, ROOT)) {
    const name = entry.ObjectName;
    if (!entry.IsDirectory || !name.startsWith(prefix) || name === keep)
      continue;
    await storage.remove(zone.storage, ROOT + name + "/");
    deleted++;
  }
  return deleted;
}

module.exports = { stage, prune, cachePath, folder, links, PREFIX, keys };
