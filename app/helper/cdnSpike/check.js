// The daily check of every site the CDN serves (#3259). For each site with
// CDN settings it looks at what could drift without anyone noticing:
//
// - the zone: still there, fetching from the site's origin-only host, with
//   its storage cache, the settings setup gave it, and the site's hostname
//   with a certificate and HTTPS forced;
// - the zone's edge rules (rules.js), none missing, changed or switched off;
// - the site's record under host.<host> (dns.js), pointing at the zone, or
//   at the proxy while the site has a password or a fallback is in force;
// - the certificates: the zone's for the site's domain, and the proxy's, kept
//   ready for a fallback. Asking the proxy for it is what makes the proxy
//   issue it in the first place; it renews it itself from then on, through
//   the challenge rule;
// - the storage cache: how often warming found pages there (warm.js). Under
//   half on the last two runs means staging no longer reaches it, as when the
//   storage cache's undocumented layout changes (stage.js).
//
// It emails the maintainer when any site has a problem, every day until it
// is fixed.
//
// Print the report without sending email, in a unit:
//   node app/helper/cdnSpike/check.js
const tls = require("tls");
const config = require("config");
const client = require("models/client");
const api = require("./api");
const site = require("./site");
const dns = require("./dns");
const rules = require("./rules");
const { ZONE } = require("./setup");
const { originHost, status } = require("./index");

const DAY = 24 * 60 * 60 * 1000;
// The CDN renews its certificates about a month ahead, the proxy at 30 days
const CERT_DAYS = 14;
const STORAGE_SHARE = 0.5;
// Warming with fewer edge misses than this says nothing about the storage
const STORAGE_SAMPLES = 20;
const TIMEOUT_MS = 30 * 1000;
// The proxy, as staging reaches it (stage.js)
const LOOPBACK = "127.0.0.1";

// The IDs of the blogs with CDN settings
async function sites() {
  const ids = new Set();
  let cursor = "0";
  do {
    const reply = await client.scan(cursor, {
      MATCH: "blog:*:cdnSpike:site",
      COUNT: 1000,
    });
    cursor = String(reply.cursor);
    for (const key of reply.keys) ids.add(key.split(":")[1]);
  } while (cursor !== "0");
  return [...ids];
}

// The certificate the server at address presents for host: whether it is
// valid for host, and the days it has left
function certificate(address, host) {
  return new Promise((resolve) => {
    const socket = tls.connect(
      {
        host: address,
        port: 443,
        servername: host,
        rejectUnauthorized: false,
        timeout: TIMEOUT_MS,
      },
      () => {
        const cert = socket.getPeerCertificate();
        const mismatch =
          cert && cert.subject
            ? tls.checkServerIdentity(host, cert)
            : new Error("no certificate");
        const error = !socket.authorized
          ? String(socket.authorizationError)
          : mismatch
            ? mismatch.message
            : null;
        const days = cert.valid_to
          ? Math.floor((Date.parse(cert.valid_to) - Date.now()) / DAY)
          : null;
        socket.end();
        resolve({ error, days });
      }
    );
    socket.on("timeout", () => socket.destroy(new Error("timed out")));
    socket.on("error", (err) => resolve({ error: err.message, days: null }));
  });
}

function certProblem(name, cert) {
  if (cert.error) return `${name} certificate: ${cert.error}`;
  if (cert.days < CERT_DAYS)
    return `${name} certificate expires in ${cert.days} days`;
  return null;
}

// The problems of one site, as sentences
async function checkSite(blogID) {
  const problems = [];
  const stored = await site.stored(blogID);
  if (!stored) return problems;
  const blog = await require("models/blog/get")({ id: blogID });
  if (!blog) return ["the site no longer exists, but its CDN settings do"];

  let zone;
  try {
    zone = await api.zone(stored.zoneID);
  } catch (err) {
    return [`zone ${stored.zoneID}: ${err.message}`];
  }
  if (zone.Suspended) problems.push("the zone is suspended");

  const origin = "https://" + originHost(blog.handle);
  if (zone.OriginUrl !== origin)
    problems.push(`the zone fetches from ${zone.OriginUrl}, not ${origin}`);
  if (String(zone.PermaCacheStorageZoneId) !== String(stored.storageID))
    problems.push("the zone's storage cache is not the site's storage zone");
  for (const [name, value] of Object.entries(ZONE))
    if (zone[name] !== value)
      problems.push(`zone setting ${name} is ${zone[name]}, not ${value}`);

  const hostname = (zone.Hostnames || []).find(
    (h) => String(h.Value).toLowerCase() === stored.host
  );
  if (!hostname) problems.push(`the zone doesn't serve ${stored.host}`);
  else {
    if (!hostname.HasCertificate)
      problems.push(`the zone has no certificate for ${stored.host}`);
    if (!hostname.ForceSSL) problems.push("the zone doesn't force HTTPS");
  }

  problems.push(...rules.differences(zone.EdgeRules || []));

  if (stored.edge) {
    const offZone = stored.locked === "1" || stored.fallback === "1";
    const wanted = offZone ? dns.proxyTarget() : stored.name + ".b-cdn.net";
    const found = await dns.records().current(stored.edge);
    if (!found) problems.push(`${stored.edge} has no record`);
    else if (found.target !== wanted)
      problems.push(`${stored.edge} points at ${found.target}, not ${wanted}`);
  }

  // The proxy serves the hostname only as the site's domain
  if (String(blog.domain || "").toLowerCase() !== stored.host)
    problems.push(
      `the site's domain isn't ${stored.host}, so a fallback can't serve it`
    );

  const [zoneCert, proxyCert] = await Promise.all([
    certificate(stored.name + ".b-cdn.net", stored.host),
    certificate(LOOPBACK, stored.host),
  ]);
  problems.push(
    ...[certProblem("zone", zoneCert), certProblem("proxy", proxyCert)].filter(
      Boolean
    )
  );

  const recent = ((await status(blogID)) || { history: [] }).history
    .map((entry) => entry.warm && entry.warm.storage)
    .filter((s) => s && s.hit + s.miss >= STORAGE_SAMPLES)
    .slice(0, 2);
  const share = (s) => s.hit / (s.hit + s.miss);
  if (recent.length === 2 && recent.every((s) => share(s) < STORAGE_SHARE))
    problems.push(
      `warming found pages in the storage cache ${recent
        .map((s) => Math.round(share(s) * 100) + "%")
        .join(" and ")} of the time on the last two runs`
    );

  return problems;
}

// { sites: [{ blogID, handle, host, problems }] }, sites with problems only
async function check() {
  const found = [];
  if (!config.bunny.secret) return { sites: found };
  for (const blogID of await sites()) {
    const stored = (await site.stored(blogID)) || {};
    let problems;
    try {
      problems = await checkSite(blogID);
    } catch (err) {
      problems = [`the check failed: ${err.message}`];
    }
    if (problems.length)
      found.push({
        blogID,
        handle: stored.handle || "",
        host: stored.host || "",
        problems,
      });
  }
  return { sites: found };
}

// Emails when any site has a problem. deps.sendEmail(view) must reject on
// failure.
async function run(deps = {}) {
  const report = await check();
  const sent = report.sites.length > 0;
  if (sent && deps.sendEmail)
    await deps.sendEmail({
      count: report.sites.length,
      sites: report.sites,
    });
  return { report, sent };
}

module.exports = run;
module.exports.check = check;
module.exports.certificate = certificate;

if (require.main === module) {
  check()
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exit();
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
