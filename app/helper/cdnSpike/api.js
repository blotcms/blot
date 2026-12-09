const config = require("config");

const API = "https://api.bunny.net";
const TIMEOUT_MS = 15000;

async function call(path, body, method = "POST") {
  const res = await fetch(API + path, {
    method,
    headers: {
      AccessKey: config.bunny.secret,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`CDN API ${path}: ${res.status} ${text}`.slice(0, 300));
  }

  if (method === "DELETE") return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

exports.call = call;

// Switches an edge rule of the zone on or off. The rule's GUID goes in the
// path; the body's Id is an integer in the API's schema, so it is left out.
exports.setRule = (zoneID, ruleID, enabled) =>
  call(`/pullzone/${zoneID}/edgerules/${ruleID}/setEdgeRuleEnabled`, {
    Value: enabled,
  });

// Empties the zone's whole cache. Only a full purge is safe: purges by URL
// or tag miss some locations (#3259).
exports.purge = (zoneID) => call(`/pullzone/${zoneID}/purgeCache`);

// The zone's edge rules: [{ Guid, Description, Enabled, ... }]
exports.rules = async (zoneID) =>
  (await call(`/pullzone/${zoneID}`, undefined, "GET")).EdgeRules || [];

// Adds a rule, or replaces the one whose Guid the body carries
exports.saveRule = (zoneID, rule) =>
  call(`/pullzone/${zoneID}/edgerules/addOrUpdate`, rule);

// Deletes one of the zone's edge rules, by GUID
exports.deleteRule = (zoneID, ruleID) =>
  call(`/pullzone/${zoneID}/edgerules/${ruleID}`, undefined, "DELETE");

// The zone: { Name, CacheVersion, EdgeRules, ... }
exports.zone = (zoneID) => call(`/pullzone/${zoneID}`, undefined, "GET");

// The storage zone with this name: { Name, Password, StorageHostname, ... }
exports.storageZone = async (name) => {
  const found = await call(
    `/storagezone?page=1&perPage=1000&search=${encodeURIComponent(name)}`,
    undefined,
    "GET"
  );
  const zones = Array.isArray(found) ? found : found.Items || [];
  const zone = zones.find((z) => z.Name === name);
  if (!zone) throw new Error(`CDN API: no storage zone ${name}`);
  return zone;
};
