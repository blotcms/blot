// Builds the uptime and response-time figures on the hosting guide
// (views/how/configure/hosting.html) from updown.io, which checks the
// service every few seconds from cities around the world. Run it on your
// own machine now and then, like npm run featured, and commit the result:
//
//   npm run hosting-stats [-- <speed check token>]
//
// It reads a read-only updown API key from BLOT_UPDOWN_API_KEY (the
// checkout's .env) and writes ./stats.json, which ./index.js hands to the
// page.
//
// The checks are those on the status page (status.blot.im: the sites, the
// dashboard and the CDN), or every enabled check if the key can't read
// status pages. Their outages are merged, so a day counts as down if any
// check was down that day, and uptime is the share of time none was. A
// partial downtime, seen from some locations only, isn't an outage.
// Response times come from one check: the token passed, or else the first.
//
// Uptime and the calendar cover the past 12 months, by
// UTC day; response times cover the past 30 days.

const fs = require("fs/promises");
const { join } = require("path");

const API = "https://updown.io/api";
const KEY = process.env.BLOT_UPDOWN_API_KEY;
const STATUS_PAGE_HOST = "status.blot.im";
const OUTPUT = join(__dirname, "stats.json");

const DAY = 24 * 60 * 60 * 1000;
const CALENDAR_DAYS = 365;
// The calendar's columns: an 8px dot and the 5px gap after it
// (css/documentation-layout.css, .uptime-calendar)
const DOT_PX = 8;
const WEEK_PX = 13;
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

async function get(path, params = {}) {
  const url = new URL(API + path);
  for (const [name, value] of Object.entries(params))
    url.searchParams.set(name, value);

  const res = await fetch(url, { headers: { "X-API-KEY": KEY } });

  if (!res.ok) {
    const err = new Error(`updown ${path}: ${res.status} ${res.statusText}`);
    err.status = res.status;
    throw err;
  }

  return res.json();
}

// 99.98 for 99.981, to two places or as many as asked: never rounded up,
// so never 100 unless it is
const percent = (value, places = 2) => {
  if (value >= 100) return "100";
  const scale = 10 ** places;
  return (Math.floor(value * scale) / scale)
    .toFixed(places)
    .replace(/\.?0+$/, "");
};

// "0.16" for 156 milliseconds: the page gives times in seconds
const seconds = (ms) => (ms / 1000).toFixed(2);

// "minute" for 60 seconds, "30 seconds", "10 minutes": how often a check
// runs, after "every"
const every = (seconds) => {
  if (seconds % 60) return `${seconds} seconds`;
  const minutes = seconds / 60;
  return minutes === 1 ? "minute" : `${minutes} minutes`;
};

const duration = (seconds) => {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
};

// "1 hour 11 minutes" for duration's "1 h 11 min", for tiles wide enough
const durationLong = (seconds) => {
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (seconds < 60) return plural(Math.round(seconds), "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest
    ? `${plural(hours, "hour")} ${plural(rest, "minute")}`
    : plural(hours, "hour");
};

// Total downtime in minutes alone ("71 min", "71 minutes"), easier to
// take in than hours and minutes
const minutesShort = (seconds) => `${Math.round(seconds / 60)} min`;
const minutesLong = (seconds) => {
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
};

// A tile's figure in full ("downtime_long") and the class that swaps it
// for the abbreviation in narrower tiles when it's long ("downtime_class",
// css/documentation-layout.css, .is-wide). A class, not a section, since
// the docs build mangles sections inside attributes
const longForm = (name, value) => ({
  [name + "_long"]: value || "None",
  [name + "_class"]: value && value.length > 12 ? "is-wide" : "",
});

const startOfDay = (time) => Math.floor(time / DAY) * DAY;

const dayLabel = (time) => {
  const date = new Date(time);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
};

// Every downtime that ended since a time, or hasn't ended, page by page
// (100 a page, newest first) until one ended before it
async function downtimesSince(token, since) {
  const downtimes = [];
  for (let page = 1; ; page++) {
    const batch = await get(`/checks/${token}/downtimes`, { page });
    for (const downtime of batch) {
      // Newest first, and a check's downtimes don't overlap: once one
      // ended before the range, so did the rest. One still going, or that
      // ended inside the range, counts (downBetween clips it to the range)
      if (downtime.ended_at && Date.parse(downtime.ended_at) < since)
        return downtimes;
      downtimes.push(downtime);
    }
    if (batch.length < 100) return downtimes;
  }
}

// The checks on the status page, or every enabled check
async function statusChecks(checks) {
  try {
    const pages = await get("/status_pages");
    const page = pages.find((page) =>
      [page.url, page.custom_domain]
        .filter(Boolean)
        .some((url) => url.includes(STATUS_PAGE_HOST))
    );
    if (page && page.checks && page.checks.length)
      return page.checks
        .map((token) => checks.find((check) => check.token === token))
        .filter(Boolean);
  } catch (err) {
    if (err.status !== 401 && err.status !== 403) throw err;
  }
  return checks.filter((check) => check.enabled);
}

// The outages of every check as [start, end] times, overlaps merged
function mergeOutages(downtimes, now) {
  const intervals = downtimes
    .filter((downtime) => !downtime.partial)
    .map((downtime) => [
      Date.parse(downtime.started_at),
      downtime.ended_at ? Date.parse(downtime.ended_at) : now,
    ])
    .sort((a, b) => a[0] - b[0]);

  const merged = [];
  for (const [start, end] of intervals) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

// Milliseconds of outage between two times
const downBetween = (outages, from, to) =>
  outages.reduce(
    (sum, [start, end]) =>
      sum + Math.max(0, Math.min(end, to) - Math.max(start, from)),
    0
  );

// The past CALENDAR_DAYS days in columns of seven, filled backwards from
// today at the foot of the last column, so the last column is always full
// and the first holds what is left over at its foot. Not weekdays: a row
// is the same weekday all along, but no row is any one weekday. Each
// column names its month when the month's first day falls in it.
function calendar(outages, monitoredSince, now) {
  const today = startOfDay(now);
  const first = today - (CALENDAR_DAYS - 1) * DAY;

  const days = [];
  let upDays = 0;
  let counted = 0;

  for (let day = first; day <= today; day += DAY) {
    if (day + DAY <= monitoredSince) {
      days.push({ day, state: "none", title: `${dayLabel(day)}: no data` });
      continue;
    }

    const down = downBetween(outages, day, Math.min(day + DAY, now)) / 1000;
    counted++;
    if (!down) upDays++;
    days.push({
      day,
      state: down ? "down" : "up",
      title: `${dayLabel(day)}: ${down ? duration(down) + " down" : "no downtime"}`,
    });
  }

  return { ...columns(days), up_days: upDays, days: counted };
}

// Days (oldest first, each { day, state, title }, day a UTC midnight) in
// columns of seven ending with the last, the first padded at its top
function columns(days) {
  const padded = Array.from({ length: (7 - (days.length % 7)) % 7 }, () => ({
    state: "outside",
    title: "",
  })).concat(days);

  const weeks = [];
  for (let i = 0; i < padded.length; i += 7) {
    const column = padded.slice(i, i + 7);
    const firstOfMonth = column.find(
      ({ day }) => day !== undefined && new Date(day).getUTCDate() === 1
    );
    weeks.push({
      month: firstOfMonth
        ? MONTHS[new Date(firstOfMonth.day).getUTCMonth()]
        : "",
      days: column.map(({ state, title }) => ({ state, title })),
    });
  }

  // The first column names its month if no later column in it does
  if (!weeks[0].month && days.length) {
    const month = MONTHS[new Date(days[0].day).getUTCMonth()];
    if (!weeks.slice(1, 3).some((week) => week.month)) weeks[0].month = month;
  }

  return {
    weeks,
    months: timeline(weeks),
    width: weeks.length * WEEK_PX - (WEEK_PX - DOT_PX),
  };
}

// The months along the calendar's timeline, evenly spaced a twelfth of a
// year apart (css/documentation-layout.css): the latest at the column it
// begins in, the rest back from it, so each lands within a week of where
// it begins. left is in pixels from the calendar's left edge
function timeline(weeks) {
  const starts = weeks
    .map((week, i) => (week.month ? { name: week.month, i } : null))
    .filter(Boolean);
  if (!starts.length) return [];
  const spacing = (52.18 * WEEK_PX) / 12;
  const latest = starts[starts.length - 1].i * WEEK_PX;
  return starts
    .map(({ name }, k) => ({
      name,
      left: Math.round((latest - (starts.length - 1 - k) * spacing) * 10) / 10,
    }))
    .filter(({ left }) => left >= 0);
}

async function main() {
  if (!KEY) {
    console.error(
      "Set BLOT_UPDOWN_API_KEY (a read-only key from updown.io/settings) in .env"
    );
    process.exit(1);
  }

  const allChecks = await get("/checks");
  const checks = await statusChecks(allChecks);

  if (!checks.length) {
    console.error("No checks found");
    process.exit(1);
  }

  const token = process.argv[2];
  const speedCheck = token
    ? allChecks.find((check) => check.token === token)
    : checks[0];

  if (!speedCheck) {
    console.error(
      "No such check. Pass a token, one of:\n" +
        allChecks.map((check) => `  ${check.token}  ${check.url}`).join("\n")
    );
    process.exit(1);
  }

  const now = Date.now();
  const yearAgo = now - 365 * DAY;
  const monthAgo = now - 30 * DAY;
  const range = {
    from: new Date(monthAgo).toISOString(),
    to: new Date(now).toISOString(),
  };

  const [month, byLocation, nodes, ...downtimes] = await Promise.all([
    get(`/checks/${speedCheck.token}/metrics`, range),
    get(`/checks/${speedCheck.token}/metrics`, { ...range, group: "host" }),
    get("/nodes"),
    ...checks.map((check) => downtimesSince(check.token, yearAgo)),
  ]);

  const outages = mergeOutages(downtimes.flat(), now);

  // Uptime from when every check was running, at most a year back
  const monitoredSince = Math.max(
    ...checks.map((check) => Date.parse(check.created_at))
  );
  const uptime = (from) => {
    from = Math.max(from, monitoredSince);
    return percent(
      100 - (100 * downBetween(outages, from, now)) / (now - from)
    );
  };

  const yearOutages = outages.filter(([, end]) => end > yearAgo);
  const downSeconds = downBetween(outages, yearAgo, now) / 1000;

  // The longest outage that ended in the past year, from start to end
  const longest = Math.max(
    0,
    ...yearOutages.map(([start, end]) => end - start)
  );

  // updown's timings are phases that add up to the whole request: looking
  // up the name, connecting, the TLS handshake, then the response, from
  // asking for the page to its first byte. The page gives the whole, what
  // a first visit waits for, and that last phase, what a reader waits for
  // once connected, as a browser reuses its connection for the pages
  // after. updown counts the responses under each of a few times too, by
  // that last phase
  const requests = month.requests;
  const within = (ms) =>
    percent(
      (100 * requests.by_response_time["under" + ms]) / requests.samples,
      1
    );

  // The average response from each location, fastest first
  const locations = Object.entries(byLocation)
    .filter(([name]) => nodes[name])
    .sort(([, a], [, b]) => a.timings.response - b.timings.response)
    .map(([name, metrics]) => ({
      city: nodes[name].city,
      country: nodes[name].country,
      seconds: seconds(metrics.timings.response),
    }));

  const days = calendar(outages, monitoredSince, now);

  const stats = {
    generated: new Date(now).toISOString().slice(0, 10),
    generated_label: dayLabel(now),
    checks: checks.map((check) => check.alias || check.url),
    check_every: every(speedCheck.period),
    reliability: {
      uptime_year: uptime(yearAgo),
      outages: yearOutages.length,
      downtime: yearOutages.length ? minutesShort(downSeconds) : "None",
      longest_outage: yearOutages.length ? duration(longest / 1000) : "None",
      ...longForm("downtime", yearOutages.length && minutesLong(downSeconds)),
      ...longForm(
        "longest_outage",
        yearOutages.length && durationLong(longest / 1000)
      ),
      calendar: days,
    },
    speed: {
      check: speedCheck.alias || speedCheck.url,
      average_seconds: seconds(month.timings.response),
      full_seconds: seconds(month.timings.total),
      within_500: within(500),
      slowest: locations[locations.length - 1] || null,
      locations_count: locations.length,
      locations,
    },
  };

  await fs.writeFile(OUTPUT, JSON.stringify(stats, null, 2) + "\n");

  const { calendar: _, ...summary } = stats.reliability;
  console.log(`Wrote ${OUTPUT}`);
  console.log("Checks:", stats.checks.join(", "));
  console.log("Speed from:", stats.speed.check);
  console.log(JSON.stringify({ ...stats, reliability: summary }, null, 2));
  console.log(
    `Calendar: ${days.up_days} of ${days.days} days without downtime`
  );
}

if (require.main === module)
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });

module.exports = { columns };
