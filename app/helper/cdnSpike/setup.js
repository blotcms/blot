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
const client = require("models/client");
const flushProxies = require("helper/flushProxies");
const api = require("./api");
const site = require("./site");
const rules = require("./rules");
const { keys: stagedKeys } = require("./stage");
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

const SCRIPT = fs.readFileSync(path.join(__dirname, "edge-script.txt"), "utf8");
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
  if (await site.retired(blogID))
    throw new Error("a teardown didn't finish: run it again first");

  const made = { name, host, handle };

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

    // The bypass stays on until the site is switched on from its Flags page,
    // as setEnabled(false) leaves it: until then no change starts a run, so
    // nothing would purge a page the zone kept
    const rule = await rules.ensure(zone.Id, storage.Name);
    await api.setRule(zone.Id, rule.bypass, true);
    log("rules");

    await api.call(`/pullzone/${zone.Id}/addHostname`, { Hostname: host });
    await certificate(host, log);
    await api.call(`/pullzone/${zone.Id}/setForceSSL`, {
      Hostname: host,
      ForceSSL: true,
    });
    log("hostname", host);

    // What a run staged went to an earlier storage zone, if any: forget it,
    // so the first run uploads every page and file to this one
    await client.del([stagedKeys.pages(blogID), stagedKeys.assets(blogID)]);
    await site.set(blogID, made);
    log("settings written");

    // A request to an origin-only host before now got a redirect, since the
    // site had no settings, and the proxy keeps it until a purge
    await flushProxies([originHost(handle), fallbackHost(handle)]);
    return site.get(blogID);
  } catch (err) {
    log("setup failed, taking down what was made:", err.message);
    const failed = await remove(made, log);
    if (failed.length) log("delete these by hand:", failed.join(", "));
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

// Stops the zone serving the site, then deletes what setup made. A delete
// that fails leaves the record, so running teardown again finishes the job.
async function teardown({ blogID, log = console.log }) {
  let made = await site.stored(blogID);
  if (made) {
    await site.retire(blogID);
    log("settings removed");
  } else {
    made = await site.retired(blogID);
    if (!made) throw new Error("the site has no CDN settings");
    log("finishing an earlier teardown");
  }

  // Flushes stop purging the origin-only hosts once the settings are gone,
  // so empty them now: a page cached there must not outlive a later change
  if (made.handle)
    await flushProxies([originHost(made.handle), fallbackHost(made.handle)]);

  const failed = await remove(made, log);
  if (failed.length)
    throw new Error(
      `could not delete ${failed.join(", ")}: run teardown again`
    );
  await site.forget(blogID);
}

// Deletes each resource that exists, checking its name first: only what
// setup made for this site is deleted. Resolves with the ones it couldn't.
async function remove(made, log) {
  const steps = [
    ["/pullzone/", made.zoneID],
    ["/compute/script/", made.scriptID],
    ["/storagezone/", made.storageID],
  ];
  const failed = [];
  for (const [kind, id] of steps) {
    if (!id) continue;
    try {
      let found;
      try {
        found = await api.call(kind + id, undefined, "GET");
      } catch (err) {
        if (/: 404\b/.test(err.message)) {
          log("already gone", kind + id);
          continue;
        }
        throw err;
      }
      if (!found || found.Deleted) {
        log("already gone", kind + id);
        continue;
      }
      if (found.Name !== made.name) {
        log("not deleting", kind + id, "named", found.Name);
        continue;
      }
      await api.call(kind + id, undefined, "DELETE");
      log("deleted", kind + id);
    } catch (err) {
      log("could not delete", kind + id, err.message);
      failed.push(kind + id);
    }
  }
  return failed;
}

module.exports = { setup, teardown, validHost, validName };
