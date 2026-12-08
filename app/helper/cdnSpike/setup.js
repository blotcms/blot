// Makes and takes down the CDN resources that serve one site (#3259): a
// replicated storage zone for its pages, a pull zone that fetches from the
// site's origin-only host, the zone's script, and the hostname readers use,
// with its certificate. The site's CDN settings (site.js) are written last
// and removed first, so the site is never served by half a setup.
//
// The hostname must already point at the zone, through a name Blot controls
// (see README.md, Domains): the certificate is issued over HTTP. A root
// domain can't, since it can't be a CNAME without the DNS host flattening it,
// so it is refused.
const fs = require("fs");
const path = require("path");
const config = require("config");
const api = require("./api");
const site = require("./site");
const rules = require("./rules");
const { originHost, fallbackHost } = require("./index");

// Where the storage zone's copies live: its main region and the replicas,
// as for the first prototype zone
const STORAGE_REGION = "DE";
const REPLICAS = [
  "UK",
  "SE",
  "NY",
  "LA",
  "SG",
  "SYD",
  "BR",
  "JH",
  "CZ",
  "ES",
  "MI",
  "WA",
  "HK",
  "JP",
];

// The pull zone's settings beside its origin. Pages stay at the edge until a
// run purges them, whatever the origin's headers say.
const ZONE = {
  Type: 0, // Standard tier
  CacheControlMaxAgeOverride: 31919000,
  DisableCookies: true,
  EnableQueryStringOrdering: true,
  EnableAccessControlOriginHeader: true,
  EnableLogging: true,
  LoggingIPAnonymizationEnabled: true,
  FollowRedirects: false,
  VerifyOriginSSL: true,
};

const SCRIPT = fs.readFileSync(path.join(__dirname, "edge-script.ts"), "utf8");
const MIDDLEWARE = 2;

const CERT_TRIES = 10;
const CERT_WAIT_MS = 15 * 1000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A name for the site's resources: lowercase letters, digits and hyphens
function validName(name) {
  return /^[a-z0-9][a-z0-9-]{2,40}[a-z0-9]$/.test(name);
}

// A hostname with at least three labels: example.com is a root domain
function validHost(host) {
  const labels = String(host).toLowerCase().split(".");
  return (
    labels.length >= 3 &&
    labels.every((label) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))
  );
}

// Makes every resource, or none: a failure takes down what was made so far.
// Resolves with the site's settings.
async function setup({ blogID, handle, name, host, log = console.log }) {
  if (!config.bunny.secret) throw new Error("no CDN API key");
  if (!blogID || !handle) throw new Error("which site?");
  if (!validName(name)) throw new Error(`bad resource name: ${name}`);
  host = String(host || "").toLowerCase();
  if (!validHost(host))
    throw new Error(`${host} is a root domain or not a hostname: refused`);
  if (await site.stored(blogID))
    throw new Error("the site already has CDN settings: take them down first");

  const made = { name, host };

  try {
    const storage = await api.call("/storagezone", {
      Name: name,
      Region: STORAGE_REGION,
      ReplicationRegions: REPLICAS,
      ZoneTier: 1, // SSD, as for the first zone
    });
    made.storageID = storage.Id;
    made.storage = storage.Name;
    log("storage zone", storage.Id, storage.Name);

    const zone = await api.call("/pullzone", {
      Name: name,
      OriginUrl: "https://" + originHost(handle),
      ...ZONE,
    });
    made.zoneID = zone.Id;
    log("pull zone", zone.Id, name + ".b-cdn.net");

    const script = await api.call("/compute/script", {
      Name: name,
      ScriptType: MIDDLEWARE,
      Code: SCRIPT.replace(
        "{{ORIGIN}}",
        "https://" + fallbackHost(handle)
      ).replace("{{ASSETS}}", config.cdn.origin),
    });
    made.scriptID = script.Id;
    await api.call(`/compute/script/${script.Id}/publish`, {});
    await api.call(`/pullzone/${zone.Id}`, { MiddlewareScriptId: script.Id });
    log("script", script.Id);

    // Off, except the always-on ones, until the first run switches them
    await rules.ensure(zone.Id, storage.Name);
    log("rules");

    await api.call(`/pullzone/${zone.Id}/addHostname`, { Hostname: host });
    await certificate(host, log);
    await api.call(`/pullzone/${zone.Id}/setForceSSL`, {
      Hostname: host,
      ForceSSL: true,
    });
    log("hostname", host);

    await site.set(blogID, made);
    log("settings written");
    return site.get(blogID);
  } catch (err) {
    log("setup failed, taking down what was made:", err.message);
    await remove(made, log);
    throw err;
  }
}

// The free certificate is issued once the hostname reaches the zone, which
// takes as long as the DNS change takes to spread
async function certificate(host, log) {
  for (let i = 1; ; i++) {
    try {
      await api.call(
        `/pullzone/loadFreeCertificate?hostname=${encodeURIComponent(host)}`,
        undefined,
        "GET"
      );
      return;
    } catch (err) {
      if (i >= CERT_TRIES) throw err;
      log("no certificate yet, trying again:", err.message);
      await wait(CERT_WAIT_MS);
    }
  }
}

// Removes the site's settings, then what setup made
async function teardown({ blogID, log = console.log }) {
  const made = await site.stored(blogID);
  if (!made) throw new Error("the site has no CDN settings");
  await site.remove(blogID);
  log("settings removed");
  await remove(made, log);
}

// Deletes each resource that exists, checking its name first: only what
// setup made for this site is deleted
async function remove(made, log) {
  const steps = [
    ["/pullzone/", made.zoneID],
    ["/compute/script/", made.scriptID],
    ["/storagezone/", made.storageID],
  ];
  for (const [kind, id] of steps) {
    if (!id) continue;
    try {
      const found = await api.call(kind + id, undefined, "GET");
      if (found.Name !== made.name) {
        log("not deleting", kind + id, "named", found.Name);
        continue;
      }
      await api.call(kind + id, undefined, "DELETE");
      log("deleted", kind + id);
    } catch (err) {
      log("could not delete", kind + id, err.message);
    }
  }
}

module.exports = { setup, teardown, validHost, validName };
