const config = require("../../../config");
const email = require("../../../helper/email");
const clfdate = require("../../../helper/clfdate");
const prettySize = require("../../../helper/prettySize");
const client = require("../../../models/client");
const lock = require("../../../helper/lock");
const { schedule } = require("../../util/scheduleExclusive");
const syncDelays = require("./syncDelays");
const liveLag = require("./liveLag");
const probeMacServer = require("./probeMacServer");

const MAC_SERVER_ADDRESS = config.icloud.server_address;
const Authorization = config.icloud.secret;

const DISK_SPACE_WARNING_THRESHOLD = config.icloud.diskSpaceWarning;
const DISK_SPACE_LIMIT = config.icloud.diskSpaceLimit;

const ICLOUD_SPACE_WARNING_THRESHOLD = config.icloud.iCloudSpaceWarning;
const ICLOUD_SPACE_LIMIT = config.icloud.iCloudSpaceLimit;

const DAY = 24 * 60 * 60 * 1000;

// Which notifications have gone out lives in Redis so that however many
// processes run the check, each condition emails once. The space warnings
// used to be sent once per process lifetime (until the next deploy), so they
// now repeat daily while the condition lasts. The "down" marker has no such
// repeat: it is cleared when the server recovers, which is what lets the next
// outage notify again; the long TTL only bounds a marker nobody cleared.
const SPACE_NOTIFICATION_TTL = DAY;
const DOWN_NOTIFICATION_TTL = 7 * DAY;

// A delay is announced once, like an outage, and its recovery once. Another
// delay within the hour after a recovery isn't announced, so a lag that
// hovers around the limit doesn't send an email every few minutes.
const DELAY_NOTIFICATION_TTL = 7 * DAY;
const DELAY_QUIET_TTL = 60 * 60 * 1000;

// How long after the Mac recovers before its own network check, which may not
// have run again yet, can report a problem of its own
const MAC_NETWORK_QUIET_TTL = 5 * 60 * 1000;

const fetch = require("./rateLimitedFetchWithRetriesAndTimeout");

// key("icloud_server_down") is also read by macServerDown.js
const key = (type) => "icloud:macserver-stats:notified:" + type;

// True the first time within the ttl that a notification of this type is due
const shouldNotify = (type, ttl) => lock.once(key(type), ttl);

const check = async () => {
  console.log(clfdate(), "Checking Mac server stats");
  let stats;
  // Only a failure to fetch or validate /stats means the macserver is down.
  // Redis errors in the notification state below must never look like an outage.
  try {
    // fetching stats
    // readBody keeps the timeout armed while the body is read, so a stalled
    // reply fails the check instead of hanging it
    const body = await fetch(MAC_SERVER_ADDRESS + "/stats", {
      readBody: true,
      headers: { Authorization },
    });

    stats = JSON.parse(body.toString());

    // a full disk reports 0, which is a reading, not a missing one
    if (!stats || typeof stats.disk_bytes_available !== "number") {
      throw new Error("No stats returned");
    }

    stats.disk_available_human = prettySize(stats.disk_bytes_available / 1000);

    // The macserver answers with a null iCloud quota when its own quota lookup
    // failed (e.g. a CloudKit network blip). It is up, so that is not an
    // outage: skip the quota checks until the next minute.
    if (typeof stats.icloud_bytes_available === "number") {
      stats.icloud_available_human = prettySize(
        stats.icloud_bytes_available / 1000
      );
    }
  } catch (error) {
    console.log(clfdate(), "Error connecting to mac server: ", error);
    let notify = false;
    try {
      notify = await shouldNotify("icloud_server_down", DOWN_NOTIFICATION_TTL);
    } catch (redisError) {
      console.error(clfdate(), "Could not record server down", redisError);
    }
    if (notify) {
      // Probe while the outage is on, so the email says what kind it is
      let probe = { lines: [], verdict: "" };
      try {
        probe = await probeMacServer();
        console.log(
          clfdate(),
          "Mac server probes:",
          probe.lines,
          probe.verdict
        );
      } catch (probeError) {
        console.error(clfdate(), "Could not probe the mac server", probeError);
      }
      email.ICLOUD_SERVER_DOWN(null, {
        error: error.message,
        probes: probe.lines,
        verdict: probe.verdict,
      });
    }
    return;
  }

  console.log(clfdate(), "Mac server stats: ", stats);

  try {
    // Check if server recovered from being down. DEL says whether the marker
    // was there, so exactly one process announces the recovery.
    if (await client.del(key("icloud_server_down"))) {
      email.ICLOUD_SERVER_RECOVERED(null, {
        network: describeNetwork(stats.network),
      });
      await client.set(key("icloud_server_recovered_quiet"), "1", {
        PX: MAC_NETWORK_QUIET_TTL,
      });
    }

    await checkMacNetwork(stats.network);

    await checkAppleEvents(stats.apple_events);

    if (stats.disk_bytes_available < DISK_SPACE_LIMIT) {
      console.log(clfdate(), "Disk space is low");
      if (await shouldNotify("disk_space_low", SPACE_NOTIFICATION_TTL)) {
        email.ICLOUD_DISK_LIMIT(null, stats);
      }
    } else if (stats.disk_bytes_available < DISK_SPACE_WARNING_THRESHOLD) {
      console.log(clfdate(), "Disk space is running out");
      if (await shouldNotify("disk_space_warning", SPACE_NOTIFICATION_TTL)) {
        email.ICLOUD_APPROACHING_DISK_LIMIT(null, stats);
      }
    }

    if (typeof stats.icloud_bytes_available !== "number") {
      console.log(clfdate(), "Mac server could not report iCloud quota");
    } else if (stats.icloud_bytes_available < ICLOUD_SPACE_LIMIT) {
      console.log(clfdate(), "iCloud drive space is low");
      if (await shouldNotify("icloud_space_low", SPACE_NOTIFICATION_TTL)) {
        email.ICLOUD_QUOTA_LIMIT(null, stats);
      }
    } else if (stats.icloud_bytes_available < ICLOUD_SPACE_WARNING_THRESHOLD) {
      console.log(clfdate(), "iCloud drive space is running out");
      if (await shouldNotify("icloud_space_warning", SPACE_NOTIFICATION_TTL)) {
        email.ICLOUD_APPROACHING_QUOTA_LIMIT(null, stats);
      }
    }
  } catch (error) {
    // Redis failure: skip notifying this tick, the next one retries
    console.error(
      clfdate(),
      "Could not update Mac server notifications",
      error
    );
  }

  try {
    await checkDelays(stats);
  } catch (error) {
    console.error(clfdate(), "Could not check iCloud sync delays", error);
  }
};

// The macserver's own network check (macserver/networkCheck.js), in lines
// for an email. An older macserver doesn't report one.
const describeNetwork = (network) => {
  if (!network) return ["The macserver did not report its own network check."];
  const describe = (label, outage) =>
    `${label}: ${outage.kind} from ${outage.started_at}` +
    (outage.ended_at ? ` to ${outage.ended_at}` : "") +
    ` (${outage.minutes} min). Blot: ${outage.blot_error || "ok"}. ` +
    `Control: ${outage.control_error || "ok"}.`;
  const lines = [`The Mac's own check now: ${network.state}.`];
  if (network.current_outage)
    lines.push(describe("Current outage", network.current_outage));
  if (network.last_outage)
    lines.push(describe("Last outage", network.last_outage));
  return lines;
};

// Blot reaches the Mac, but the Mac says it can't reach Blot (or anywhere):
// its pushes are failing. Emails once, and again for the next one after
// the Mac reports it fixed.
const checkMacNetwork = async (network) => {
  if (!network) return;
  if (network.state === "ok") {
    await client.del(key("icloud_mac_network"));
    return;
  }
  console.warn(clfdate(), "Mac server reports a network problem:", network);
  // Straight after an outage the Mac's own check, which runs every minute,
  // can still be failing: the recovery email already covers that outage
  if (await client.exists(key("icloud_server_recovered_quiet"))) return;
  if (await shouldNotify("icloud_mac_network", DOWN_NOTIFICATION_TTL)) {
    email.ICLOUD_MACSERVER_NETWORK(null, {
      state: network.state,
      network: describeNetwork(network),
    });
  }
};

// The macserver can't run AppleScript (macserver/appleEventsCheck.js), so
// every iCloud setup fails until someone approves its macOS permissions.
// Emails once, and again for the next one after the check passes. An older
// macserver doesn't report it.
const checkAppleEvents = async (appleEvents) => {
  if (!appleEvents) return;
  if (appleEvents.state === "ok") {
    await client.del(key("icloud_apple_events"));
    return;
  }
  console.warn(clfdate(), "Mac server can't run AppleScript:", appleEvents);
  if (await shouldNotify("icloud_apple_events", DOWN_NOTIFICATION_TTL)) {
    email.ICLOUD_MACSERVER_APPLESCRIPT(null, {
      error: appleEvents.error,
      since: appleEvents.since,
    });
  }
};

// Emails when iCloud sync falls behind (see syncDelays.js), and again once it
// has caught up
const checkDelays = async (stats) => {
  const samples = await liveLag.recent(syncDelays.LAG_WINDOW_MS);
  const reasons = syncDelays(stats, samples);

  if (reasons.length) {
    console.warn(clfdate(), "iCloud sync is delayed:", reasons);
    if (await client.exists(key("icloud_sync_delayed_quiet"))) return;
    if (await shouldNotify("icloud_sync_delayed", DELAY_NOTIFICATION_TTL)) {
      email.ICLOUD_SYNC_DELAYED(null, { reasons, stats });
    }
    return;
  }

  if (await client.del(key("icloud_sync_delayed"))) {
    await client.set(key("icloud_sync_delayed_quiet"), "1", {
      PX: DELAY_QUIET_TTL,
    });
    email.ICLOUD_SYNC_RECOVERED();
  }
};

// Every minute, in one process per minute
module.exports = () => schedule("icloud-macserver-stats", "* * * * *", check);
module.exports.check = check;
module.exports.checkDelays = checkDelays;
