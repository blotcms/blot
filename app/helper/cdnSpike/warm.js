// Fills every CDN location with the site's busiest pages after a publish
// (#3259), so the first reader anywhere gets a page from the edge (~10-50 ms)
// rather than from storage (~100 ms). Each request goes to one edge server
// per location, picked from the CDN's public list of edge servers.
//
// Warming also checks the publish: a location whose home page doesn't match
// what was stored is still serving an old copy, and is reported.
const crypto = require("crypto");
const https = require("https");
const client = require("../../models/client");

const LIST = "https://bunnycdn.com/api/system/edgeserverlist";
const POPS_KEY = "cdnSpike:pops";
const POPS_TTL_S = 24 * 60 * 60;
const CONCURRENCY = 24;
const TIMEOUT_MS = 8000;
const USER_AGENT = "Blot CDN prototype";

// One request to an edge server, bypassing DNS
function request(ip, host, path, encoding) {
  return new Promise((resolve) => {
    const started = Date.now();
    const req = https.request(
      {
        host: ip,
        servername: host,
        path,
        method: "GET",
        headers: {
          Host: host,
          "User-Agent": USER_AGENT,
          "Accept-Encoding": encoding,
        },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            server: res.headers.server || "",
            cache: res.headers["cdn-cache"] || "",
            storage: res.headers["perma-cache"] || "",
            body: Buffer.concat(chunks),
            ms: Date.now() - started,
          })
        );
        res.on("error", () => resolve({ status: 0 }));
      }
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: 0 }));
    req.end();
  });
}

async function pool(items, worker) {
  const queue = items.slice();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) await worker(queue.shift());
    })
  );
}

// { "DE1": "79.127.216.111", ... }: the first edge server that answered in
// each location, found by asking every server for a small file
async function pops(host) {
  const cached = await client.get(POPS_KEY);
  if (cached) return JSON.parse(cached);

  const res = await fetch(LIST, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const ips = await res.json();
  const found = {};
  await pool(ips, async (ip) => {
    const reply = await request(ip, host, "/robots.txt", "identity");
    // e.g. "BunnyCDN-DE1-1331": the location is the middle part
    const match = /^[^-]+-([A-Z0-9]+)-/.exec(reply.server);
    if (reply.status === 200 && match && !found[match[1]]) found[match[1]] = ip;
  });
  if (Object.keys(found).length)
    await client.set(POPS_KEY, JSON.stringify(found), { EX: POPS_TTL_S });
  return found;
}

// Requests each path at every location. homeHash is the stored home page's
// hash, to find locations still serving an old one.
async function warm(host, paths, homeHash) {
  const started = Date.now();
  const locations = await pops(host);
  const jobs = [];
  for (const [pop, ip] of Object.entries(locations))
    for (const path of paths) jobs.push({ pop, ip, path });

  let ok = 0;
  // How often an edge miss found the page in the storage cache, which
  // staging filled just before. Most should: the daily check (check.js)
  // alerts when they don't, as when the storage cache's undocumented layout
  // changes (stage.js).
  const storage = { hit: 0, miss: 0 };
  const stale = new Set();
  const failed = new Set();
  await pool(jobs, async ({ pop, ip, path }) => {
    // Browsers ask for brotli, and the edge keeps a copy per encoding
    const reply = await request(ip, host, path, "br, gzip");
    if (reply.status === 200) ok++;
    else failed.add(pop);
    if (reply.status === 200 && reply.cache !== "HIT") {
      if (reply.storage === "HIT") storage.hit++;
      else if (reply.storage) storage.miss++;
    }
    if (path !== "/" || !homeHash) return;
    const plain = await request(ip, host, path, "identity");
    const hash = crypto
      .createHash("sha1")
      .update(plain.body || "")
      .digest("hex");
    if (plain.status === 200 && hash !== homeHash) stale.add(pop);
  });

  return {
    locations: Object.keys(locations).length,
    requests: jobs.length,
    ok,
    failed: [...failed].sort(),
    stale: [...stale].sort(),
    storage,
    seconds: +((Date.now() - started) / 1000).toFixed(1),
  };
}

module.exports = { warm, pops };
