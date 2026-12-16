const redis = require("redis");

// Key classes, matched against the full key. Order matters: the first match
// wins, so the specific blog:* classes come before the generic "list" one.
const CLASSES = [
  ["info", /^blog:[^:]+:info$/],
  ["domain", /^domain:/],
  ["handle", /^handle:/],
  ["template", /^template:[^:]+:[^:]+:info$/], // template IDs are owner:slug
  ["patterns", /^template:[^:]+:[^:]+:url_patterns$/],
  ["owners", /^template:owned_by:[^:]+$/],
  ["view", /^template:[^:]+:[^:]+:view:/],
  ["views", /^template:[^:]+:[^:]+:all_views$/],
  ["session", /^sess:/],
  ["readonly", /^blot:read-only$/],
  ["user", /^user:[^:]+:info$/],
  ["sessionsAfter", /^user:[^:]+:sessions_after$/],
  ["url", /^blog:[^:]+:url:/],
  ["entry", /^blog:[^:]+:entry:/],
  ["tags", /^blog:[^:]+:tags:/],
  ["list", /^blog:/],
];

// Small, hot keys read on nearly every blog or dashboard request, rarely
// written, and no more numerous than blogs, templates, users or sessions.
// Template views and their lists are read on every fullView fill (several
// round trips, one after another, on the request that misses), written only
// when a template is built, and named by template files, never by requests.
// The read-only freeze (helper/readOnly) is one key, read by every dashboard
// page and almost always missing; Redis tracks a missing key too, so "not
// frozen" is served locally until an operator sets it.
// Keys named after a request path (entries, entry and template URLs,
// redirects) are left out: crawlers and scanners would flood the cache and
// evict these, and Redis tracks every key read, even a missing one, until it
// is written, so they would also refill the server's tracking table.
const ALLOWED = new Set([
  "info",
  "domain",
  "handle",
  "template",
  "patterns",
  "owners",
  "view",
  "views",
  "session",
  "user",
  "sessionsAfter",
  "readonly",
]);

// Classes with their own bounded share of the cache, each evicting its own
// least recently used entry when full, so they can never push out the blog,
// domain, handle and template keys every blog request reads. Those share the
// rest, and models/redis sizes the whole cache's maxEntries above these caps
// plus every blog's hot keys, so a full capped class never makes the cache
// evict anything else. URL patterns are read on every render too, but there is
// a set for every template, installed or not, so previews could flood it.
// Views are a few KB on average but unbounded (a view can inline a whole
// stylesheet), so their class is bounded by bytes too (CLASS_BYTE_CAPS).
// Each fill reads many views, partial lookups and names which don't exist
// (cached empty), so their cap is generous: at 2,000 the class was full
// within the hour and evicting while it held under a fifth of its bytes.
const CLASS_CAPS = {
  patterns: 2000,
  owners: 500,
  view: 8000,
  views: 500,
  session: 500,
  user: 500,
  // When an account last ended its sessions (models/user/sessions): read
  // beside the user on every signed-in dashboard request, missing for most
  // accounts, and written only when one ends its sessions
  sessionsAfter: 500,
};

// Rough value bytes (approxBytes) a capped class may hold before it evicts
// its least recently used entries, whatever its entry count
const CLASS_BYTE_CAPS = {
  view: 16 * 1024 * 1024,
};

function classify(key) {
  key = String(key);
  for (const [name, pattern] of CLASSES) if (pattern.test(key)) return name;
  return "other";
}

// A key's shape with its IDs and paths starred out, to count reads and
// writes per kind of key: blog:<id>:entry:/a/b is blog:*:entry:*, and
// user:<id>:info is user:*:info. The first segment is kept, a blog key's
// third (its kind) and a fourth that ends it, and another key's last segment
// after an ID. Only words are kept, so handles and paths are never logged.
const WORD = /^[a-z_]{1,24}$/i;
function keyPattern(key) {
  const parts = String(key).split(":");
  const word = (part) => (WORD.test(part) ? part : "*");
  if (parts.length === 1) return word(parts[0]);
  if (parts[0] === "blog" && parts.length > 2) {
    const kept = ["blog", "*", word(parts[2])];
    if (parts.length === 4) kept.push(word(parts[3]));
    else if (parts.length > 4) kept.push("*");
    return kept.join(":");
  }
  if (parts.length === 2) return parts[0] + ":*";
  return parts[0] + ":*:" + word(parts[parts.length - 1]);
}

// Commands whose first key is written, to count writes per key pattern beside
// the uncached reads: a key read often but written rarely is a candidate for
// the allowlist.
const WRITES = new Set(
  (
    "APPEND DEL DECR DECRBY EXPIRE EXPIREAT GETDEL GETSET HDEL HINCRBY HMSET " +
    "HSET HSETNX INCR INCRBY LPOP LPUSH LREM LSET LTRIM MSET PERSIST PEXPIRE " +
    "RENAME RPOP RPUSH SADD SET SETEX SETNX SMOVE SPOP SREM UNLINK ZADD " +
    "ZINCRBY ZREM ZREMRANGEBYRANK ZREMRANGEBYSCORE ZPOPMIN ZPOPMAX"
  ).split(" ")
);

// Bounds the pattern counters: a key format nobody expected lands in "~more"
// rather than growing the map.
const MAX_PATTERNS = 300;

function countPattern(map, name, bytes) {
  let entry = map.get(name);
  if (!entry) {
    if (map.size >= MAX_PATTERNS) name = "~more";
    entry = map.get(name);
    if (!entry) map.set(name, (entry = { count: 0, bytes: 0 }));
  }
  entry.count++;
  entry.bytes += bytes;
}

// Rough heap bytes of a reply: one byte per character of a string (as V8
// stores Latin-1 strings) plus a header per string, array and object. An
// estimate to compare classes and patterns by, not a measurement. It runs on
// every uncached read, so it looks at most 32 items of an array, map or
// object, two levels deep, and scales up from them: a list of every entry in
// a blog costs as little to size as a short one.
const SAMPLE = 32;
function approxBytes(value, depth = 0) {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return 16 + value.length;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (Buffer.isBuffer(value)) return 16 + value.length;
  if (typeof value !== "object" || depth > 1) return 16;
  const next = depth + 1;
  let count;
  let sampled = 0;
  let total = 0;
  if (Array.isArray(value)) {
    count = value.length;
    sampled = Math.min(count, SAMPLE);
    for (let i = 0; i < sampled; i++) total += 8 + approxBytes(value[i], next);
  } else if (value instanceof Map) {
    count = value.size;
    for (const [k, v] of value) {
      if (sampled === SAMPLE) break;
      sampled++;
      total += 16 + approxBytes(k, next) + approxBytes(v, next);
    }
  } else {
    // An object's keys are listed in full, once: a hash's fields, a few dozen
    const keys = Object.keys(value);
    count = keys.length;
    sampled = Math.min(count, SAMPLE);
    for (let i = 0; i < sampled; i++)
      total += 16 + keys[i].length + approxBytes(value[keys[i]], next);
  }
  return 16 + (sampled ? Math.round((total / sampled) * count) : 0);
}

// A command is cached only if it has keys and every one is allowlisted. The
// returned class names the command in the counters: the first key's class
// when allowed, otherwise the first key class which is not allowed.
function classifyKeys(keys) {
  if (!keys || !keys.length) return { cache: false, className: "other" };
  const classes = keys.map(classify);
  const blocked = classes.find((name) => !ALLOWED.has(name));
  return blocked
    ? { cache: false, className: blocked }
    : { cache: true, className: classes[0] };
}

// Redis invalidates a key on every connection tracking it, including the one
// which wrote it, but sends that push after the reply to the write. The client
// can act on the reply before the push has been read (they can arrive in
// separate chunks, which happens under load), so a read straight after our own
// write could be served the value cached before it. The client therefore
// forgets allowlisted keys itself as it sends a write (see forgetWrittenKeys,
// wired up by models/redis); the push which follows only repeats that.

// Client-side cache which only caches (and asks the server to track) an
// allowlist of keys. Tracking runs in node-redis's OPTIN mode: the server
// remembers a key for this connection only when CLIENT CACHING YES precedes
// the read, which node-redis sends itself, as part of the read, for each read
// cacheableRead allows. node-redis refuses a CLIENT CACHING sent any other way.
class AllowlistClientSideCache extends redis.BasicClientSideCache {
  constructor(options) {
    super({
      ...options,
      trackingMode: "optin",
      cacheable: (command, keys) => this.cacheableRead(command, keys),
    });
    // Cumulative per-class counters:
    // { info: { hits, misses, bypass, evictions } }
    this.classStats = {};
    // True while a read is being sent, so it is not mistaken for a write
    this.sendingRead = false;
    // The read cacheableRead last turned away, until it is sent
    this.pendingBypass = null;
    this.classCaps = (options && options.classCaps) || CLASS_CAPS;
    this.classByteCaps = (options && options.classByteCaps) || CLASS_BYTE_CAPS;
    // Per byte-capped class, its listed entries' rough bytes in total, and
    // each listed cache key's bytes
    this.classBytes = new Map();
    this.entryBytes = new Map();
    // Per capped class, its cache keys from least to most recently used,
    // and each listed cache key's class
    this.cappedOrder = new Map();
    this.cappedClassOf = new Map();
    // Per "COMMAND|key pattern", the reads that bypass the cache and the
    // writes this process sends: { count, bytes } (bytes only for reads)
    this.bypassPatterns = new Map();
    this.writePatterns = new Map();
  }

  // Entries and rough value bytes per class of what the cache holds now.
  // Walks node-redis's debugging iterators, which neither touch the LRU order
  // nor copy values; about 10,000 entries, once a minute.
  classSizes() {
    // Internal to node-redis: an upgrade without them loses only this figure
    const sizes = {};
    if (
      typeof this.keySetEntries !== "function" ||
      typeof this.entryEntries !== "function"
    )
      return sizes;
    const classOf = new Map();
    for (const [key, cacheKeys] of this.keySetEntries()) {
      const className = classify(key);
      for (const cacheKey of cacheKeys) classOf.set(cacheKey, className);
    }
    for (const [cacheKey, entry] of this.entryEntries()) {
      const className = classOf.get(cacheKey) || "other";
      const size =
        sizes[className] || (sizes[className] = { entries: 0, bytes: 0 });
      size.entries++;
      // A read still in flight is a promise entry, with no value yet
      if ("value" in entry) size.bytes += approxBytes(entry.value);
    }
    return sizes;
  }

  // The base class stores every entry through set() and reads it through
  // get(), so these keep each capped class's own LRU order beside it.
  set(cacheKey, cacheEntry, keys, ...rest) {
    const className = keys && keys.length ? classify(keys[0]) : null;
    const cap = className && this.classCaps[className];
    if (!cap) return super.set(cacheKey, cacheEntry, keys, ...rest);

    let order = this.cappedOrder.get(className);
    if (!order) this.cappedOrder.set(className, (order = new Map()));

    // Make room in this class first: if the whole cache is full, the base
    // class would otherwise evict its oldest entry, maybe a blog record, to
    // fit this one, and the class would then shrink back to its cap anyway.
    if (!order.has(cacheKey) && order.size >= cap)
      this.trimClass(className, order, cap - 1);

    super.set(cacheKey, cacheEntry, keys, ...rest);
    order.delete(cacheKey);
    order.set(cacheKey, true);
    this.cappedClassOf.set(cacheKey, className);

    // The base class sets a promise entry as it sends the read, then the
    // value entry once the reply is in: only the value has a size
    const byteCap = this.classByteCaps[className];
    if (byteCap) {
      const bytes = "value" in cacheEntry ? approxBytes(cacheEntry.value) : 0;
      this.addBytes(className, cacheKey, bytes);
      if (this.classBytes.get(className) > byteCap)
        this.trimClassBytes(className, order, byteCap);
    }
  }

  addBytes(className, cacheKey, bytes) {
    const before = this.entryBytes.get(cacheKey) || 0;
    if (bytes) this.entryBytes.set(cacheKey, bytes);
    else this.entryBytes.delete(cacheKey);
    this.classBytes.set(
      className,
      (this.classBytes.get(className) || 0) + bytes - before
    );
  }

  // Forgets entries the base class already dropped (see trimClass), then
  // evicts the class's least recently used entries until it fits. An entry
  // bigger than the whole cap is evicted too, once everything older is gone.
  trimClassBytes(className, order, byteCap) {
    for (const cacheKey of order.keys()) {
      if (this.has(cacheKey)) continue;
      order.delete(cacheKey);
      this.cappedClassOf.delete(cacheKey);
      this.addBytes(className, cacheKey, 0);
    }
    while (this.classBytes.get(className) > byteCap && order.size) {
      this.delete(order.keys().next().value);
      this.recordEvictions(1);
      this.count(className, "evictions");
    }
  }

  get(cacheKey, ...rest) {
    const entry = super.get(cacheKey, ...rest);
    const className = entry !== undefined && this.cappedClassOf.get(cacheKey);
    if (className) {
      const order = this.cappedOrder.get(className);
      order.delete(cacheKey);
      order.set(cacheKey, true);
    }
    return entry;
  }

  delete(cacheKey) {
    super.delete(cacheKey);
    const className = this.cappedClassOf.get(cacheKey);
    if (!className) return;
    this.cappedOrder.get(className).delete(cacheKey);
    this.cappedClassOf.delete(cacheKey);
    if (this.entryBytes.has(cacheKey)) this.addBytes(className, cacheKey, 0);
  }

  clear(resetStats) {
    super.clear(resetStats);
    this.cappedOrder.clear();
    this.cappedClassOf.clear();
    this.classBytes.clear();
    this.entryBytes.clear();
  }

  // Entries the base class dropped without going through delete() (an
  // invalidation, or its own eviction) are still listed: forget those first,
  // so they don't count against the cap, then evict this class's least
  // recently used entries until it fits.
  trimClass(className, order, cap) {
    for (const cacheKey of order.keys()) {
      if (this.has(cacheKey)) continue;
      order.delete(cacheKey);
      this.cappedClassOf.delete(cacheKey);
      if (this.entryBytes.has(cacheKey)) this.addBytes(className, cacheKey, 0);
    }
    while (order.size > cap) {
      this.delete(order.keys().next().value);
      this.recordEvictions(1);
      this.count(className, "evictions");
    }
  }

  // Drops the cached values for every allowlisted key named in a command's
  // arguments, as the command is sent. Called for every command except the
  // cached reads, so any write (a plain command, a script or a MULTI) counts.
  // A read in flight when this runs is not cached when its reply arrives, and
  // a read sent afterwards reaches Redis behind the write on this connection.
  forgetWrittenKeys(args) {
    if (this.sendingRead || !Array.isArray(args)) return;
    this.countWrite(args);
    for (const arg of args) {
      if (typeof arg === "string" && ALLOWED.has(classify(arg)))
        redis.BasicClientSideCache.prototype.invalidate.call(this, arg);
    }
  }

  // Counts a write by its command and first key's pattern. A script's keys
  // follow its key count: EVALSHA <sha> <numkeys> <key>...
  countWrite(args) {
    const command = typeof args[0] === "string" ? args[0].toUpperCase() : "";
    let key = args[1];
    if (command === "EVAL" || command === "EVALSHA") {
      if (!(Number(args[2]) > 0)) return;
      key = args[3];
    } else if (!WRITES.has(command)) return;
    if (typeof key !== "string") return;
    countPattern(this.writePatterns, command + "|" + keyPattern(key), 0);
  }

  sendRead(fn) {
    this.sendingRead = true;
    try {
      return fn();
    } finally {
      this.sendingRead = false;
    }
  }

  // node-redis asks this for every read it could cache: true sends the read
  // with CLIENT CACHING YES and caches the reply (handleCache), false sends it
  // as it is. A read turned away is counted here and remembered until it is
  // sent (takeBypass), so its reply's size can be counted too.
  cacheableRead(command, keys) {
    const { cache, className } = classifyKeys(keys);
    if (cache) return true;
    this.count(className, "bypass");
    const name = String(command).toUpperCase();
    this.pendingBypass = {
      command: name,
      pattern:
        name + "|" + (keys && keys.length ? keyPattern(keys[0]) : "(no key)"),
    };
    return false;
  }

  // Called by models/redis as each command is sent: the pattern of the read
  // cacheableRead just turned away, if this command is it, or null. node-redis
  // sends that read in the same tick as it asks, before any other command.
  takeBypass(args) {
    const bypass = this.pendingBypass;
    this.pendingBypass = null;
    if (!bypass || !Array.isArray(args)) return null;
    return String(args[0]).toUpperCase() === bypass.command
      ? bypass.pattern
      : null;
  }

  countBypassReply(pattern, reply) {
    countPattern(this.bypassPatterns, pattern, approxBytes(reply));
  }

  count(className, field) {
    const stats =
      this.classStats[className] ||
      (this.classStats[className] = {
        hits: 0,
        misses: 0,
        bypass: 0,
        evictions: 0,
      });
    stats[field]++;
  }

  // Only called for reads cacheableRead allowed. fn sends the read, with
  // CLIENT CACHING YES ahead of it; isStorable says whether Redis accepted
  // that, and the base class caches the reply only if it did.
  async handleCache(client, parser, fn, transformReply, typeMapping, ...rest) {
    const { className } = classifyKeys(parser.keys);

    // The base class only calls this on a miss, so a hit sends nothing
    let sent = false;
    const send = () => {
      sent = true;
      this.count(className, "misses");
      return this.sendRead(fn);
    };

    const result = await super.handleCache(
      client,
      parser,
      send,
      transformReply,
      typeMapping,
      ...rest
    );
    // The wrapper did not run, so the base class served it from the cache
    // (or waited on a read already in flight)
    if (!sent) this.count(className, "hits");
    return result;
  }
}

AllowlistClientSideCache.classify = classify;
AllowlistClientSideCache.classifyKeys = classifyKeys;
AllowlistClientSideCache.CLASS_CAPS = CLASS_CAPS;
AllowlistClientSideCache.CLASS_BYTE_CAPS = CLASS_BYTE_CAPS;
AllowlistClientSideCache.keyPattern = keyPattern;
AllowlistClientSideCache.approxBytes = approxBytes;

module.exports = AllowlistClientSideCache;
