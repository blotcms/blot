// The zone's edge rules the prototype depends on (#3259), kept here so they
// change with the code that switches them. ensure() adds any that are
// missing and updates any that differ, matching rules by name; whether a
// rule is on is left to the run, except for rules that are always on.
const api = require("./api");
const storage = require("./storage");

// Action and trigger types, from the CDN API's schema
const ACTION = {
  overrideCacheTime: 3,
  setResponseHeader: 5,
  bypassPermaCache: 15,
  originStorage: 17,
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

// Pages the stored-pages rule may serve: not search, whose results depend
// on the query string (stage.js never stores it)
const STORED_PAGES = {
  Triggers: [
    ...PAGES.Triggers,
    {
      Type: URL_TRIGGER,
      PatternMatches: ["*/search", "*/search?*", "*/search/*"],
      PatternMatchingType: NONE,
    },
  ],
  TriggerMatchingType: ALL,
};

const NAMES = {
  headers: "orgspike pages headers",
  bypass: "orgspike bypass",
  pages: "orgspike stored pages",
  files: "orgspike files",
};
// The pages-headers rule was first made under this name
const FORMER = { [NAMES.headers]: "orgspike alt svc clear" };

function wanted(storage) {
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
      Description: NAMES.bypass,
      ...PAGES,
      ActionType: ACTION.overrideCacheTime,
      ActionParameter1: "0",
      ExtraActions: [{ ActionType: ACTION.bypassPermaCache }],
    },
    {
      Description: NAMES.pages,
      ...STORED_PAGES,
      ActionType: ACTION.originStorage,
      ActionParameter1: String(storage.id),
      // The API refuses the action without the zone's name beside its ID
      ActionParameter2: storage.name,
      ExtraActions: [],
    },
    {
      Description: NAMES.files,
      alwaysOn: true,
      // Not files versioned by their query string, which stage.js never
      // stores: the zone's script fetches those from the CDN host
      Triggers: [
        {
          Type: URL_TRIGGER,
          PatternMatches: [FILES],
          PatternMatchingType: ANY,
        },
        {
          Type: URL_TRIGGER,
          PatternMatches: [FILES + "?*"],
          PatternMatchingType: NONE,
        },
      ],
      TriggerMatchingType: ALL,
      ActionType: ACTION.originStorage,
      ActionParameter1: String(storage.id),
      ActionParameter2: storage.name,
      // Versioned, so a reload needn't revalidate them, as on the CDN host
      ExtraActions: [
        {
          ActionType: ACTION.browserCacheHeader,
          ActionParameter1: "public, max-age=31536000, immutable",
        },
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

// Resolves with { bypass, pages } GUIDs. Once per zone and process: rules
// are only changed by this code and by hand.
function ensure(zoneID, storageName) {
  const id = zoneID + ":" + storageName;
  if (!ensured.has(id))
    ensured.set(
      id,
      sync(zoneID, storageName).catch((err) => {
        ensured.delete(id);
        throw err;
      })
    );
  return ensured.get(id);
}

async function sync(zoneID, storageName) {
  const zone = await storage.zone(storageName);
  const existing = await api.rules(zoneID);
  const guids = {};

  for (const rule of wanted(zone)) {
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

  // A new rule's GUID is only known once it exists
  if (Object.values(guids).includes(null)) {
    for (const r of await api.rules(zoneID))
      if (r.Description in guids) guids[r.Description] = r.Guid;
  }

  return { bypass: guids[NAMES.bypass], pages: guids[NAMES.pages] };
}

module.exports = { ensure, NAMES };
