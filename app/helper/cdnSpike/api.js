const config = require("config");

const API = "https://api.bunny.net";
const TIMEOUT_MS = 15000;

async function call(path, body) {
  const res = await fetch(API + path, {
    method: "POST",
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
}

// Switches an edge rule of the zone on or off. The rule's GUID goes in the
// path; the body's Id is an integer in the API's schema, so it is left out.
exports.setRule = (zoneID, ruleID, enabled) =>
  call(`/pullzone/${zoneID}/edgerules/${ruleID}/setEdgeRuleEnabled`, {
    Value: enabled,
  });

// Empties the zone's whole cache. Only a full purge is safe: purges by URL
// or tag miss some locations (#3259).
exports.purge = (zoneID) => call(`/pullzone/${zoneID}/purgeCache`);
