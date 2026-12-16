// Warns the maintainer before Redis or the host it runs on hits a limit
// (blotcms/blot#2041, #2261):
//
// - The kernel's TCP memory count nearing tcp_mem[1], where TCP memory
//   pressure starts. A kernel bug once leaked this count upwards until bursts
//   to Redis were dropped; on the combined host it is mostly the proxy's
//   sockets. The host's 5-minute cron (config/redis/bin/tcpmem-log.sh) stores
//   each sample in Redis at SAMPLE_KEY, and this check reads it, since the
//   units run in containers. The count and the RAM and disk fields describe
//   the whole host.
//   A sample that stops arriving means that monitoring stopped, which is
//   alerted too.
// - A stale backup: backup.sh (config/redis/bin) records each upload at
//   BACKUP_KEY, and the daily one's copy to Backblaze B2 at OFFSITE_KEY. Over
//   BACKUP_STALE_MS (two missed hourly runs) or OFFSITE_STALE_MS (two missed
//   daily runs) since the recorded time is alerted. A missing key is not
//   (hosts without backups or offsite stay quiet); one that can't be read is.
//   The same goes for the storage bucket's daily copy to B2
//   (config/storage-bucket/bin/offsite-sync.sh), recorded at
//   STORAGE_OFFSITE_KEY, past STORAGE_OFFSITE_STALE_MS.
// - Redis's memory nearing maxmemory. With noeviction, writes fail at the
//   limit. maxmemory being unset is alerted too, but only on a host that
//   promote.sh has marked active (/etc/blot-redis/active): a host still
//   being built or drilled has no marker and may not be bootstrapped yet.
// - The memory available on the machine this check runs on staying under
//   HOST_MEMORY_ALERT of its total (blotcms/blot#2261). It is read from
//   /proc/meminfo by whichever process wins the scheduled run (host-memory.js),
//   so it describes the host, which also runs Redis.
//   A reading under the limit must hold for HOST_MEMORY_CHECKS runs in a row
//   before it is emailed.
// - A failed background save. Redis keeps taking writes
//   (stop-writes-on-bgsave-error no), but nothing new reaches disk until a
//   save succeeds.
// - Events since the last check (redis-host-events.js): errors that mean Redis
//   refused writes, other errors in bulk, rejected connections, a restart or
//   switch to another host, and slow commands.
//
// Conditions are states, emailed once when they start and once when they
// clear (with a few points of hysteresis, so a reading hovering at a threshold
// does not flap). A rise in the host's TCP memory pressure counter is an
// event, like those above. What has been emailed, and the counters events are
// measured from, are kept in Redis at STATE_KEY, so they survive restarts and
// deploys.
//
// Nothing can flood the inbox: a condition's emails are at least
// CONDITION_MIN_INTERVAL apart and an event type's at least EVENT_COOLDOWN
// apart, with what happened in between merged into the next one.
//
// When Redis itself is unreachable this check fails quietly: that outage is
// /redis-health's to report, not this check's.
//
// Print the report without sending email or saving anything:
//   NODE_PATH=app node app/scheduler/check-redis-host.js
const {
  SLOWLOG_ENTRIES,
  SLOWLOG_ALERT_US,
  FORK_ALERT_US,
  ERROR_ALERT_COUNT,
  parseInfo,
  observe,
  detect,
  merge,
} = require("./redis-host-events");

const SAMPLE_KEY = "blot:redis-host:tcpmem";
const BACKUP_KEY = "blot:redis-host:backup";
// Same format, written after a daily upload to B2. Absent where offsite isn't
// configured (tests, development).
const OFFSITE_KEY = "blot:redis-host:offsite";
// "<iso time> <objects> <bytes>", written after each successful daily copy of
// the storage bucket to B2 (config/storage-bucket/bin/offsite-sync.sh). Absent
// where it isn't configured.
const STORAGE_OFFSITE_KEY = "blot:storage:offsite";
const STORAGE_README_URL =
  "https://github.com/blotcms/blot/blob/master/config/storage-bucket/README.md";
const STATE_KEY = "blot:redis-host:alerts";
const README_URL =
  "https://github.com/blotcms/blot/blob/master/config/redis/README.md";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// Backups are hourly and the offsite copy daily, so these are two missed runs
// (the offsite one with some slack for a slow upload, so one bad night does
// not alert).
const BACKUP_STALE_MS = 3 * HOUR;
const OFFSITE_STALE_MS = 50 * HOUR;
// The storage bucket's copy is daily too. One failed night does not alert.
const STORAGE_OFFSITE_STALE_MS = 50 * HOUR;

// Rate limits. A condition (a state: memory high, save failing, sample stale)
// is emailed when it starts and when it clears, but not twice within this long
// for the same condition: a start or clear that comes sooner waits, and is
// sent if it still holds. If it changed state more than once meanwhile the
// email says it is flapping. The first email about a condition is immediate.
const CONDITION_MIN_INTERVAL = HOUR;

// An event (something that happened: errors, a restart, slow commands, a TCP
// pressure rise) is emailed at most once per this long for each type, the
// first one immediately. Ones that happen meanwhile are merged and sent when
// it ends. Errors that mean Redis refuses writes get a shorter wait, since
// they are what a maintainer needs to hear about again.
const EVENT_COOLDOWN = {
  default: 6 * HOUR,
  "errors-critical": HOUR,
};

// The latest state that could not be written to Redis, kept in this process
// until a write succeeds (see run()).
const unwritten = { state: null };

const eventCooldown = (type) => EVENT_COOLDOWN[type] || EVENT_COOLDOWN.default;

// Leaked or not, healthy use is a small fraction of tcp_mem[1] (sockets with
// mostly empty queues), and the leak drifted up over months, so half leaves
// weeks of warning. The proxy's sockets count too on a combined host, so check
// this still holds after the move.
const TCP_MEM_ALERT = 0.5;
const TCP_MEM_CLEAR = 0.45;

// Leaves room to raise maxmemory or move to a bigger instance before writes
// fail. maxmemory is set with room for the copy-on-write a background save
// needs (and, on a combined host, for the units), so 90% of it still leaves that.
// The daily email warns from 80%.
const MAXMEMORY_ALERT = 0.9;
const MAXMEMORY_CLEAR = 0.85;

// The host samples every 5 minutes, so this is three missed samples.
const STALE_MS = 20 * MINUTE;

// The check runs every 5 minutes. A sample can only be judged stale if the
// previous check also read Redis within this long: after an outage (or a
// restart of this process) the host needs one cron run to catch up, or every
// outage over 20 minutes would end with a false stale alert.
const CONTINUOUS_MS = 11 * MINUTE;

// MemAvailable under this fraction of MemTotal, for HOST_MEMORY_CHECKS checks
// in a row (10 minutes: a page cache blip is not a shortage), is memory the
// host is about to run out of. It leaves room to act before the kernel's OOM
// killer picks a container or Redis.
const HOST_MEMORY_ALERT = 0.1;
const HOST_MEMORY_CLEAR = 0.12;
const HOST_MEMORY_CHECKS = 2;

const TITLES = {
  "host-memory": "Host memory low",
  "tcp-mem": "TCP memory nearing tcp_mem[1]",
  "tcp-pressure": "TCP memory pressure",
  "sample-stale": "TCP memory sample stale",
  "backup-stale": "Redis backup stale",
  "offsite-stale": "Offsite Redis backup stale",
  "storage-offsite-stale": "Offsite copy of the storage bucket stale",
  maxmemory: "Redis memory nearing maxmemory",
  "maxmemory-unset": "maxmemory not set",
  "bgsave-failed": "Redis background save failing",
  "errors-critical": "Redis refused writes (OOM, MISCONF)",
  errors: "Redis errors",
  rejected: "Redis rejected connections",
  restart: "Redis restarted or switched host",
  slowlog: "Slow Redis commands",
};

const percent = (fraction) => Math.round(fraction * 100) + "%";
const gb = (bytes) => (bytes / 1024 / 1024 / 1024).toFixed(2) + "GB";
const minutes = (ms) => Math.round(ms / MINUTE) + " minutes";

// "<used>/<total>/<available>" in bytes (the host's disk fields), or null.
// Available is what df reports, which is less than total - used on a
// filesystem with reserved blocks; the older "<used>/<total>" has none (null).
function parseDisk(value) {
  const match = /^(\d+)\/(\d+)(?:\/(\d+))?$/.exec(value || "");
  if (!match || !(Number(match[2]) > 0)) return null;
  return {
    used: Number(match[1]),
    total: Number(match[2]),
    available: match[3] === undefined ? null : Number(match[3]),
  };
}

// "2026-10-07T12:00:00Z mem=123 tcp_mem=1,2,3 sockets=25 pressures=0 ...
// host=ip-10-0-0-1 active=1 ram_total=<bytes> ram_avail=<bytes>
// disk_root=<used>/<total>/<avail> disk_backups=<used>/<total>/<avail>" (tcpmem-log.sh). The
// last four (all in bytes) are for the daily email: they are null if the host
// did not report them, and disk_backups is omitted when /backups is not a
// mount. Null if it can't be read.
function parseSample(value) {
  if (!value) return null;

  const [stamp, ...pairs] = String(value).trim().split(/\s+/);
  const fields = {};
  pairs.forEach((pair) => {
    const i = pair.indexOf("=");
    if (i > 0) fields[pair.slice(0, i)] = pair.slice(i + 1);
  });

  const time = Date.parse(stamp);
  const mem = Number(fields.mem);
  const tcpMem = String(fields.tcp_mem || "")
    .split(",")
    .map(Number);

  if (!time || !fields.mem || !(mem >= 0)) return null;
  if (tcpMem.length !== 3 || !tcpMem.every((n) => n > 0)) return null;

  const pressures = Number(fields.pressures);

  return {
    time,
    mem,
    tcpMem,
    sockets: Number(fields.sockets),
    pressures: fields.pressures !== "" && pressures >= 0 ? pressures : null,
    host: String(fields.host || "unknown").replace(/[^\w.-]/g, ""),
    active: fields.active === "1",
    ramTotal: Number(fields.ram_total) > 0 ? Number(fields.ram_total) : null,
    ramAvailable: /^\d+$/.test(fields.ram_avail || "")
      ? Number(fields.ram_avail)
      : null,
    diskRoot: parseDisk(fields.disk_root),
    diskBackups: parseDisk(fields.disk_backups),
  };
}

// "2026-10-08T03:05:11Z daily daily/2026-10-08-hour-03.rdb 4123456789"
// (backup.sh). Null if it can't be read.
function parseBackup(value) {
  if (!value) return null;

  const [stamp, kind, key, bytes] = String(value).trim().split(/\s+/);
  const time = Date.parse(stamp);

  if (!time || !kind || !key) return null;

  return {
    time,
    kind: kind.replace(/[^\w-]/g, ""),
    key: key.replace(/[^\w./-]/g, ""),
    bytes: Number(bytes) > 0 ? Number(bytes) : null,
  };
}

// "2026-11-05T02:41:07Z 1234567 987654321" (offsite-sync.sh): when the copy
// finished, and the objects and bytes B2 holds. Null if it can't be read.
function parseStorageOffsite(value) {
  if (!value) return null;

  const [stamp, objects, bytes] = String(value).trim().split(/\s+/);
  const time = Date.parse(stamp);

  if (!time || !/^\d+$/.test(objects || "") || !/^\d+$/.test(bytes || ""))
    return null;

  return { time, objects: Number(objects), bytes: Number(bytes) };
}

// The INFO memory fields we need. maxmemory is compared with used_memory less
// what Redis leaves out of it (replica output buffers, the AOF buffer), as
// Redis does, so a replica's full sync doesn't look like the dataset growing.
function parseMemory(text) {
  const fields = {};
  String(text)
    .split(/\r?\n/)
    .forEach((line) => {
      const i = line.indexOf(":");
      if (i > 0) fields[line.slice(0, i)] = line.slice(i + 1).trim();
    });

  const used = Number(fields.used_memory);
  if (!(used >= 0) || fields.maxmemory === undefined) {
    throw new Error("INFO memory has no used_memory or maxmemory");
  }

  return {
    used: used - (Number(fields.mem_not_counted_for_evict) || 0),
    maxmemory: Number(fields.maxmemory) || 0,
  };
}

// Is the state on? A fraction above `alert` turns it on; one that was on stays
// on until it drops below `clear`.
const above = (fraction, wasOn, alert, clear) =>
  fraction >= (wasOn ? clear : alert);

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const duration = (ms) =>
  ms >= HOUR ? plural(Math.round(ms / HOUR), "hour") : minutes(ms);
const commas = (n) => Number(n).toLocaleString("en-US");
const ms = (us) => commas(Math.round(us / 1000)) + "ms";
const counts = (byType) =>
  Object.keys(byType)
    .sort((a, b) => byType[b] - byType[a])
    .map((type) => `${type} ${commas(byType[type])}`)
    .join(", ");
// A command in an email: inside a code span, so nothing in it is markup.
const code = (command) => "`" + String(command).replace(/`/g, "'") + "`";

// Reads everything and works out each condition and event. A condition is
// true, false, or undefined when it can't be told right now (no fresh
// sample), which leaves its state alone.
//
// What is emailed is rate limited, so a condition that flaps or an error that
// repeats cannot fill the inbox:
// - A condition's start or clear is held back until CONDITION_MIN_INTERVAL has
//   passed since the last email about that condition. It is still true or
//   false then, or it was a blip and nothing is sent. The email says so if the
//   condition changed state more than once in between.
// - An event is emailed at most once per EVENT_COOLDOWN of its type; ones that
//   happen in between are merged (counts added, slowest commands kept) and
//   sent together when the cooldown ends.
async function check(deps = {}) {
  const {
    now = Date.now(),
    client = require("../models/client"),
    lastCheckAt = null,
    keep = unwritten,
    // async () => { total, available } in bytes or null (host-memory.js). Not
    // read unless the caller passes it, so a run elsewhere (tests) says nothing
    // about the machine it happens to be on.
    hostMemory = null,
  } = deps;

  // sendCommand keeps these off the client-side cache: the sample changes
  // every 5 minutes, written by another client. One INFO (the default
  // sections hold memory, persistence, stats, errorstats and keyspace) and one
  // SLOWLOG GET: both are cheap.
  const [
    sampleValue,
    backupValue,
    offsiteValue,
    storageOffsiteValue,
    stateValue,
    infoText,
    slowlogReply,
    machine,
  ] = await Promise.all([
    client.sendCommand(["GET", SAMPLE_KEY]),
    client.sendCommand(["GET", BACKUP_KEY]),
    client.sendCommand(["GET", OFFSITE_KEY]),
    client.sendCommand(["GET", STORAGE_OFFSITE_KEY]),
    client.sendCommand(["GET", STATE_KEY]),
    client.sendCommand(["INFO"]),
    client.sendCommand(["SLOWLOG", "GET", String(SLOWLOG_ENTRIES)]),
    hostMemory ? hostMemory().catch(() => null) : null,
  ]);

  let state;
  try {
    state = JSON.parse(stateValue) || {};
  } catch (e) {
    state = {};
  }
  // The state a run could not write to Redis (see run()), if it is newer
  if (keep.state && (keep.state.updatedAt || 0) > (state.updatedAt || 0))
    state = keep.state;
  state = {
    updatedAt: state.updatedAt || 0,
    alerts: state.alerts || {},
    pressures: state.pressures || null,
    // Checks in a row with host memory under HOST_MEMORY_ALERT
    lowMemory: state.lowMemory || 0,
    // { name: { at, flaps } }: when the last email about a condition or event
    // type was sent, and how often a condition changed state since
    mail: state.mail || {},
    // { condition: last value }, to count those changes
    seen: state.seen || {},
    // { event type: data } waiting for its cooldown
    pending: state.pending || {},
    // The counters seen last time (redis-host-events.js)
    observed: state.observed || null,
  };

  const was = (name) => name in state.alerts;
  const fields = parseInfo(infoText);
  const memory = parseMemory(infoText);
  const sample = parseSample(sampleValue);
  const age = sample ? now - sample.time : null;
  const continuous = lastCheckAt !== null && now - lastCheckAt <= CONTINUOUS_MS;
  const conditions = {};
  let pressures = state.pressures;
  let pressureRise = null;

  const redis = {
    version: fields.redis_version || null,
    uptime: Number(fields.uptime_in_seconds) || 0,
    saveStatus: fields.rdb_last_bgsave_status || null,
    lastSave: Number(fields.rdb_last_save_time) * 1000 || null,
  };

  // No sample at all: the host's script isn't installed yet. Nothing to judge.
  if (sample) {
    if (age <= STALE_MS) conditions["sample-stale"] = false;
    else if (continuous) conditions["sample-stale"] = true;
  }

  // Missing key: not configured here, nothing to judge. A value that can't be
  // read counts as stale, since nothing can vouch for the backup.
  const staleBackups = {};
  [
    ["backup-stale", backupValue, BACKUP_STALE_MS, parseBackup],
    ["offsite-stale", offsiteValue, OFFSITE_STALE_MS, parseBackup],
    [
      "storage-offsite-stale",
      storageOffsiteValue,
      STORAGE_OFFSITE_STALE_MS,
      parseStorageOffsite,
    ],
  ].forEach(([name, value, limit, parse]) => {
    if (value === null || value === undefined) return;

    const backup = parse(value);
    staleBackups[name] = { age: backup ? now - backup.time : null };
    conditions[name] = !backup || now - backup.time > limit;
  });

  const fresh = conditions["sample-stale"] === false;

  if (fresh) {
    sample.fraction = sample.mem / sample.tcpMem[1];
    conditions["tcp-mem"] = above(
      sample.fraction,
      was("tcp-mem"),
      TCP_MEM_ALERT,
      TCP_MEM_CLEAR
    );
    conditions["maxmemory-unset"] = sample.active && memory.maxmemory === 0;

    // The counter is per host and since boot: a new host, or a reboot, starts
    // a new baseline without an alert.
    if (sample.pressures !== null) {
      const sameHost = pressures && pressures.host === sample.host;
      if (sameHost && sample.pressures > pressures.count) {
        pressureRise = {
          from: pressures.count,
          to: sample.pressures,
          host: sample.host,
        };
      }
      pressures = { host: sample.host, count: sample.pressures };
    }
  }

  // Unreadable leaves the condition and the count alone
  let lowMemory = state.lowMemory;
  if (machine) {
    machine.fraction = machine.available / machine.total;
    lowMemory = machine.fraction < HOST_MEMORY_ALERT ? lowMemory + 1 : 0;
    conditions["host-memory"] = was("host-memory")
      ? machine.fraction < HOST_MEMORY_CLEAR
      : lowMemory >= HOST_MEMORY_CHECKS;
  }

  if (memory.maxmemory > 0) {
    memory.fraction = memory.used / memory.maxmemory;
    conditions.maxmemory = above(
      memory.fraction,
      was("maxmemory"),
      MAXMEMORY_ALERT,
      MAXMEMORY_CLEAR
    );
  } else {
    conditions.maxmemory = false;
  }

  // Redis keeps taking writes after a failed save (redis.conf), so this is the
  // only sign that nothing new is reaching disk.
  if (redis.saveStatus) conditions["bgsave-failed"] = redis.saveStatus !== "ok";

  // Conditions: start and clear, no more often than CONDITION_MIN_INTERVAL
  const mail = { ...state.mail };
  const seen = { ...state.seen };
  const started = [];
  const cleared = [];
  const flaps = {};

  Object.keys(conditions).forEach((name) => {
    const value = conditions[name];
    if (value === undefined) return;

    const last = mail[name] || { at: 0, flaps: 0 };
    const changes = last.flaps + (name in seen && seen[name] !== value ? 1 : 0);
    const wanted = value !== was(name);
    const open = now - last.at >= CONDITION_MIN_INTERVAL;
    seen[name] = value;

    if (wanted && open) {
      (value ? started : cleared).push(name);
      flaps[name] = changes;
      mail[name] = { at: now, flaps: 0 };
    } else if (changes || mail[name]) {
      // Nothing to say, or not allowed to yet. A condition that has settled
      // back to what was last emailed has no flapping to report.
      mail[name] = { at: last.at, flaps: !wanted && open ? 0 : changes };
    }
  });

  const alerts = { ...state.alerts };
  started.forEach((name) => (alerts[name] = now));
  cleared.forEach((name) => delete alerts[name]);

  // Events: what happened since the last check, at most one email per type
  // per cooldown
  const { events, observed } = detect(
    state.observed,
    observe(fields, slowlogReply),
    { sample, now }
  );
  if (pressureRise) events["tcp-pressure"] = pressureRise;

  const pending = { ...state.pending };
  const due = {};
  const held = {};

  new Set([...Object.keys(pending), ...Object.keys(events)]).forEach((type) => {
    let data = pending[type];
    if (events[type])
      data = data ? merge[type](data, events[type]) : events[type];

    const last = mail[type] || { at: 0, flaps: 0 };
    if (now - last.at >= eventCooldown(type)) {
      due[type] = data;
      held[type] = !!pending[type];
      delete pending[type];
      mail[type] = { at: now, flaps: 0 };
    } else {
      pending[type] = data;
    }
  });

  return {
    now,
    sample,
    age,
    memory,
    machine,
    redis,
    conditions,
    staleBackups,
    started,
    cleared,
    flaps,
    events,
    due,
    held,
    send:
      started.length > 0 || cleared.length > 0 || Object.keys(due).length > 0,
    state,
    nextState: {
      updatedAt: now,
      alerts,
      pressures,
      lowMemory,
      mail,
      seen,
      pending,
      observed,
    },
  };
}

function eventMessage(type, data, report) {
  switch (type) {
    case "tcp-pressure":
      return `TCPMemoryPressures rose from ${data.from} to ${data.to} on ${data.host || "an unknown host"}: the kernel was rationing TCP buffers, so bursts of traffic to the host may have been dropped`;
    case "errors-critical":
      return `new errors that mean Redis refused writes: ${counts(data.counts)}. OOM is the maxmemory limit (\`noeviction\`), MISCONF a failed background save (\`stop-writes-on-bgsave-error yes\`), NOREPLICAS fewer replicas than \`min-replicas-to-write\``;
    case "errors":
      return `at least ${ERROR_ALERT_COUNT} new errors of a type within 5 minutes: ${counts(data.counts)}. READONLY is expected for a moment during a promotion; otherwise look for a bug in the app, whose logs show the failing commands`;
    case "rejected":
      return `Redis rejected ${commas(data.count)} connections: it was at \`maxclients\``;
    case "restart":
      return (
        "Redis restarted or a different host/process is now serving (e.g. after a promotion):\n" +
        data.incidents
          .map(
            (i) =>
              `  - ${i.reasons.join(", ")}; redis ${i.version}, up ${Math.round(i.uptime)}s` +
              (i.host ? `; the last tcpmem sample was from ${i.host}` : "")
          )
          .join("\n")
      );
    case "slowlog": {
      const lines = data.worst.map(
        (entry) =>
          `  - ${ms(entry.us)} at ${new Date(entry.at).toISOString().slice(11, 16)}Z: ${code(entry.command)}`
      );
      const rest = data.count - data.worst.length;
      if (rest > 0) lines.push(`  - and ${rest} more`);
      return (
        `${plural(data.count, "command")} took at least ${ms(SLOWLOG_ALERT_US)} (the host's slowlog):\n` +
        lines.join("\n")
      );
    }
  }
}

function message(name, report) {
  const { sample, memory, age, redis } = report;

  switch (name) {
    case "tcp-mem":
      return `${sample.mem} pages, ${percent(sample.fraction)} of tcp_mem[1] (${sample.tcpMem[1]}) on ${sample.host}`;
    case "sample-stale":
      return `the last sample from ${sample.host} is ${minutes(age)} old`;
    case "backup-stale": {
      const { age: backupAge } = report.staleBackups[name];
      return (
        (backupAge === null
          ? `the last backup recorded in \`${BACKUP_KEY}\` can't be read`
          : `the last backup was ${duration(backupAge)} ago`) +
        " (they run hourly). Look at `~/backup.log` on the host: the upload to S3, or `backup.sh` skipping " +
        `(drill host, not the active host); see [config/redis/README.md](${README_URL})`
      );
    }
    case "offsite-stale": {
      const { age: backupAge } = report.staleBackups[name];
      return (
        (backupAge === null
          ? `the last offsite backup recorded in \`${OFFSITE_KEY}\` can't be read`
          : `the last offsite backup (to Backblaze B2) was ${duration(backupAge)} ago`) +
        " (it runs daily at 03:05). Look at `~/backup.log` on the host, the `blot-b2` profile in `~ec2-user/.aws`, " +
        "B2 itself and `/etc/blot-redis/offsite-bucket`. This does not mean the S3 backups stopped; " +
        `see [config/redis/README.md](${README_URL})`
      );
    }
    case "storage-offsite-stale": {
      const { age: copyAge } = report.staleBackups[name];
      return (
        (copyAge === null
          ? `the last offsite copy of the storage bucket recorded in \`${STORAGE_OFFSITE_KEY}\` can't be read`
          : `the last offsite copy of the storage bucket (to Backblaze B2) finished ${duration(copyAge)} ago`) +
        " (it runs daily at 02:10 UTC, blot-storage-offsite.timer). Look at `~/storage-offsite.log` on the host, " +
        "`systemctl status blot-storage-offsite`, the `blot-b2-storage` profile in `~ec2-user/.aws`, B2 and " +
        "`/etc/blot/storage-offsite-bucket`. The bucket itself is not affected, but it has no recent backup; " +
        `see [config/storage-bucket/README.md](${STORAGE_README_URL})`
      );
    }
    case "host-memory":
      return (
        `${gb(report.machine.available)} of ${gb(report.machine.total)} available (${percent(report.machine.fraction)}) ` +
        `on the machine this check ran on, for ${HOST_MEMORY_CHECKS * 5} minutes. Past this the kernel's OOM killer ` +
        "picks a process: a unit, Redis or the proxy"
      );
    case "maxmemory":
      return `${gb(memory.used)} of ${gb(memory.maxmemory)} (${percent(memory.fraction)})`;
    case "maxmemory-unset":
      return `maxmemory is 0 on ${sample.host}, which is marked active`;
    case "bgsave-failed":
      return (
        `the last background save failed (\`rdb_last_bgsave_status:${redis.saveStatus}\`). ` +
        "**Urgent:** Redis keeps taking writes (`stop-writes-on-bgsave-error no`), but nothing new reaches disk " +
        "until a save succeeds, so a restart would lose what was written since the last good save. On the host check " +
        "disk space on `/var/lib/redis6` (`df -h`), the reason in `/var/log/redis6/redis6.log`, and memory " +
        "(a save that cannot fork means RAM is short or `vm.overcommit_memory` is not 1); see " +
        `[config/redis/README.md](${README_URL})`
      );
    default:
      return eventMessage(name, report.due[name], report);
  }
}

// What the email template renders
function view(report) {
  const { sample, memory, machine, age, redis } = report;
  const names = report.started.concat(Object.keys(report.due));

  const item = (name) => {
    let text;
    try {
      text = message(name, report);
    } catch (err) {
      // One alert that cannot be described must not stop the others
      text = `could not be described (${String(err && err.message).slice(0, 100)}); see the report from \`check-redis-host.js\``;
    }
    if (report.flaps[name] > 1)
      text += ` (flapping: it changed state ${report.flaps[name]} times since the last email about it)`;
    if (report.held[name])
      text += ` (includes what was held back by the limit of one email per ${duration(eventCooldown(name))})`;
    return { title: TITLES[name], message: text };
  };
  const recovered = report.cleared.map((name) => ({
    title: TITLES[name],
    note:
      report.flaps[name] > 1
        ? `flapping: it changed state ${report.flaps[name]} times since the last email about it`
        : null,
  }));

  const summary = names.length
    ? names.map((name) => TITLES[name]).join(", ")
    : "recovered: " + recovered.map((r) => r.title).join(", ");

  const readings = [];
  if (sample) {
    readings.push(
      `TCP memory on ${sample.host}: ${sample.mem} pages, ` +
        `${percent(sample.mem / sample.tcpMem[1])} of tcp_mem[1] (tcp_mem ${sample.tcpMem.join(" ")}), ` +
        `${sample.sockets} sockets, pressures=${sample.pressures}, sampled ${minutes(age)} ago`
    );
  }
  if (machine) {
    readings.push(
      `Host memory (where this check ran): ${gb(machine.available)} available of ${gb(machine.total)} (${percent(machine.fraction)})`
    );
  }
  readings.push(
    memory.maxmemory
      ? `Redis memory: ${gb(memory.used)} of maxmemory ${gb(memory.maxmemory)} (${percent(memory.used / memory.maxmemory)})`
      : `Redis memory: ${gb(memory.used)}, no maxmemory`
  );
  if (redis.saveStatus) {
    readings.push(
      `Last background save: ${redis.saveStatus}` +
        (redis.lastSave
          ? `, ${minutes(report.now - redis.lastSave)} ago`
          : "") +
        `; Redis ${redis.version || "?"}, up ${duration(redis.uptime * 1000)}`
    );
  }

  return {
    summary,
    hasAlerts: names.length > 0,
    alerts: names.map(item),
    hasRecovered: recovered.length > 0,
    recovered,
    readings,
    thresholds: {
      tcpMem: percent(TCP_MEM_ALERT),
      maxmemory: percent(MAXMEMORY_ALERT),
      hostMemory: percent(HOST_MEMORY_ALERT),
      hostMemoryMinutes: HOST_MEMORY_CHECKS * 5,
      stale: minutes(STALE_MS),
      backup: duration(BACKUP_STALE_MS),
      offsite: duration(OFFSITE_STALE_MS),
      storageOffsite: duration(STORAGE_OFFSITE_STALE_MS),
      errors: ERROR_ALERT_COUNT,
      slowlog: ms(SLOWLOG_ALERT_US),
      fork: ms(FORK_ALERT_US),
      conditionInterval: duration(CONDITION_MIN_INTERVAL),
      eventCooldown: duration(EVENT_COOLDOWN.default),
    },
  };
}

// Runs the check, emails what started, cleared or happened (within the rate
// limits), and saves the state. deps.sendEmail(view) must reject on failure;
// then nothing is saved, so the next run tries again with the same counters.
// Resolves to { report, sent }.
async function run(deps = {}) {
  const sendEmail = deps.sendEmail || (async () => {});
  const client = deps.client || require("../models/client");
  const keep = deps.keep || unwritten;
  const report = await check({ ...deps, client, keep });

  if (report.send) await sendEmail(view(report));

  if (JSON.stringify(report.nextState) !== JSON.stringify(report.state)) {
    try {
      await client.sendCommand([
        "SET",
        STATE_KEY,
        JSON.stringify(report.nextState),
      ]);
      keep.state = null;
    } catch (err) {
      // The email is out. When Redis refuses this write (OOM, or MISCONF on a
      // host still set to stop writes), without the new state the next run
      // would send the same email again, every 5 minutes: keep it here and
      // use it until a write gets through.
      keep.state = report.nextState;
      console.log(
        "Redis host check: could not save its state to Redis:",
        err && err.message
      );
    }
  }

  return { report, sent: report.send };
}

module.exports = run;
module.exports.check = check;
module.exports.view = view;
module.exports.parseSample = parseSample;
module.exports.parseMemory = parseMemory;
module.exports.parseBackup = parseBackup;
module.exports.parseStorageOffsite = parseStorageOffsite;
module.exports.parseInfo = parseInfo;
module.exports.SAMPLE_KEY = SAMPLE_KEY;
module.exports.BACKUP_KEY = BACKUP_KEY;
module.exports.OFFSITE_KEY = OFFSITE_KEY;
module.exports.STORAGE_OFFSITE_KEY = STORAGE_OFFSITE_KEY;
module.exports.STATE_KEY = STATE_KEY;
module.exports.HOST_MEMORY_ALERT = HOST_MEMORY_ALERT;
module.exports.HOST_MEMORY_CLEAR = HOST_MEMORY_CLEAR;
module.exports.HOST_MEMORY_CHECKS = HOST_MEMORY_CHECKS;
module.exports.CONDITION_MIN_INTERVAL = CONDITION_MIN_INTERVAL;
module.exports.EVENT_COOLDOWN = EVENT_COOLDOWN;

if (require.main === module) {
  // As if the previous check ran just now, so a stale sample is reported
  check({ lastCheckAt: Date.now(), hostMemory: require("./host-memory") })
    .then((report) => {
      console.log(JSON.stringify({ ...report, view: view(report) }, null, 2));
      process.exit();
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
