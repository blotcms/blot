// The zone's edge rules the prototype depends on (#3259), kept here so they
// change with the code that switches them. ensure() adds any that are
// missing and updates any that differ, matching rules by name; whether a
// rule is on is left to the run, except for rules that are always on.
const config = require("config");
const api = require("./api");

// Action and trigger types, from the CDN API's schema
const ACTION = {
  originUrl: 2,
  overrideCacheTime: 3,
  setResponseHeader: 5,
  setRequestHeader: 6,
  bypassPermaCache: 15,
  browserCacheHeader: 25,
};
const URL_TRIGGER = 0;
const ANY = 0;
const ALL = 1;
const NONE = 2;

const FILES = "*/_cdn/*";
// Every request except versioned files
const PAGES = {
  Triggers: [
    { Type: URL_TRIGGER, PatternMatches: ["*"], PatternMatchingType: ANY },
    { Type: URL_TRIGGER, PatternMatches: [FILES], PatternMatchingType: NONE },
  ],
  TriggerMatchingType: ALL,
};

const NAMES = {
  headers: "orgspike pages headers",
  bypass: "orgspike bypass",
  dynamic: "orgspike dynamic",
  files: "orgspike files",
  challenge: "orgspike challenge",
};
// The header naming the site's domain on a certificate challenge, which the
// proxy reads on the origin-only host (proxy/config/server.conf)
const CHALLENGE_HEADER = "X-Blot-Challenge-Host";
// The pages-headers rule was first made under this name
const FORMER = { [NAMES.headers]: "orgspike alt svc clear" };
// Rules of the design with an edge script and a storage origin, removed
// from a zone that still has them
const RETIRED = ["orgspike stored pages"];

function wanted() {
  return [
    {
      Description: NAMES.headers,
      alwaysOn: true,
      ...PAGES,
      // Blot advertises HTTP/3, which the CDN doesn't serve; and a browser
      // must ask again for a page rather than keep it for the edge's year
      ActionType: ACTION.setResponseHeader,
      ActionParameter1: "Alt-Svc",
      ActionParameter2: "clear",
      ExtraActions: [
        { ActionType: ACTION.browserCacheHeader, ActionParameter1: "no-cache" },
      ],
    },
    {
      // While a site changes, every page comes from us
      Description: NAMES.bypass,
      ...PAGES,
      ActionType: ACTION.overrideCacheTime,
      ActionParameter1: "0",
      ExtraActions: [{ ActionType: ACTION.bypassPermaCache }],
    },
    {
      // Search and pages with a query string never enter the storage
      // cache, which staging fills (stage.js): the edge keeps them until
      // the next purge, as before
      Description: NAMES.dynamic,
      alwaysOn: true,
      Triggers: [
        {
          Type: URL_TRIGGER,
          PatternMatches: ["*/search", "*/search?*", "*/search/*", "*?*"],
          PatternMatchingType: ANY,
        },
      ],
      TriggerMatchingType: ANY,
      ActionType: ACTION.bypassPermaCache,
      ExtraActions: [],
    },
    {
      // Versioned files come from the CDN host's edge, which a site's
      // purge never empties, rather than from this zone's storage cache,
      // which every purge starts afresh. Readers still fetch them from the
      // site's own host.
      Description: NAMES.files,
      alwaysOn: true,
      Triggers: [
        {
          Type: URL_TRIGGER,
          PatternMatches: [FILES],
          PatternMatchingType: ANY,
        },
      ],
      TriggerMatchingType: ANY,
      ActionType: ACTION.originUrl,
      ActionParameter1: config.cdn.origin + "/%{Path.1-}",
      // Versioned, so a reload needn't revalidate them, as on the CDN host
      ExtraActions: [
        {
          ActionType: ACTION.browserCacheHeader,
          ActionParameter1: "public, max-age=31536000, immutable",
        },
        { ActionType: ACTION.bypassPermaCache },
      ],
    },
    {
      // The proxy keeps a certificate for the site's domain, ready for a
      // fallback (README), and renews it with an HTTP challenge. While
      // readers reach the zone, so does the challenge: pass it to the origin
      // with the domain it is for, and never keep the answer.
      Description: NAMES.challenge,
      alwaysOn: true,
      Triggers: [
        {
          Type: URL_TRIGGER,
          PatternMatches: ["*/.well-known/acme-challenge/*"],
          PatternMatchingType: ANY,
        },
      ],
      TriggerMatchingType: ANY,
      ActionType: ACTION.setRequestHeader,
      ActionParameter1: CHALLENGE_HEADER,
      ActionParameter2: "%{Url.Hostname}",
      ExtraActions: [
        { ActionType: ACTION.overrideCacheTime, ActionParameter1: "0" },
        { ActionType: ACTION.bypassPermaCache },
      ],
    },
  ];
}

// What decides whether two rules do the same thing
function signature(rule) {
  const action = (a) => [
    Number(a.ActionType),
    a.ActionParameter1 || "",
    a.ActionParameter2 || "",
  ];
  return JSON.stringify([
    action(rule),
    (rule.ExtraActions || []).map(action),
    (rule.Triggers || []).map((t) => [
      Number(t.Type),
      t.PatternMatches || [],
      Number(t.PatternMatchingType),
    ]),
    Number(rule.TriggerMatchingType),
  ]);
}

const ensured = new Map();

// Resolves with { bypass } GUIDs. Once per zone and process: rules are only
// changed by this code and by hand.
function ensure(zoneID) {
  if (!ensured.has(zoneID))
    ensured.set(
      zoneID,
      sync(zoneID).catch((err) => {
        ensured.delete(zoneID);
        throw err;
      })
    );
  return ensured.get(zoneID);
}

async function sync(zoneID) {
  const existing = await api.rules(zoneID);
  const guids = {};

  for (const rule of wanted()) {
    const { alwaysOn, ...body } = rule;
    const found = existing.find(
      (r) =>
        r.Description === rule.Description ||
        r.Description === FORMER[rule.Description]
    );
    const enabled = alwaysOn ? true : found ? !!found.Enabled : false;
    const changed =
      !found ||
      found.Description !== rule.Description ||
      !!found.Enabled !== enabled ||
      signature(found) !== signature(rule);

    if (changed) {
      await api.saveRule(zoneID, {
        ...body,
        ...(found ? { Guid: found.Guid } : {}),
        Enabled: enabled,
      });
    }
    guids[rule.Description] = found ? found.Guid : null;
  }

  for (const r of existing)
    if (RETIRED.includes(r.Description)) await api.deleteRule(zoneID, r.Guid);

  // A new rule's GUID is only known once it exists
  if (Object.values(guids).includes(null)) {
    for (const r of await api.rules(zoneID))
      if (r.Description in guids) guids[r.Description] = r.Guid;
  }

  return { bypass: guids[NAMES.bypass] };
}

// What differs between the zone's rules and the ones wanted, for the daily
// check: a rule missing or changed by hand, or an always-on rule switched off
function differences(existing) {
  const found = [];
  for (const rule of wanted()) {
    const r = existing.find((e) => e.Description === rule.Description);
    if (!r) found.push(`rule "${rule.Description}" is missing`);
    else if (signature(r) !== signature(rule))
      found.push(`rule "${rule.Description}" differs`);
    else if (rule.alwaysOn && !r.Enabled)
      found.push(`rule "${rule.Description}" is off`);
  }
  return found;
}

module.exports = { ensure, differences, NAMES, CHALLENGE_HEADER };
