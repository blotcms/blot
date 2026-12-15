// Downloads this month's DB-IP IP to Country Lite database to
// helper/geoip's FILE. DB-IP publishes it at the start of each month, so
// until this month's appears, last month's is used. The download is checked
// before it replaces the file: it must open and place 8.8.8.8 in the US.
// Safe to run in several processes at once: each writes its own temporary
// file and renames it into place.
//
//   NODE_PATH=app node app/helper/geoip/update.js
const fs = require("fs-extra");
const path = require("path");
const zlib = require("zlib");
const fetch = require("node-fetch");
const clfdate = require("helper/clfdate");
const { FILE } = require("./index");

// A fixed, trusted URL that Blot asks for itself, so it is fetched directly
// rather than through the sandbox, which is for URLs people give Blot
const URL = (month) =>
  `https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`;

const TIMEOUT_MS = 2 * 60 * 1000;

function month(date) {
  return date.toISOString().slice(0, 7);
}

function months(now) {
  const previous = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)
  );
  return [month(now), month(previous)];
}

async function download(url) {
  const res = await fetch(url, { timeout: TIMEOUT_MS });

  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GeoIP: ${url} answered ${res.status}`);

  return zlib.gunzipSync(await res.buffer());
}

function check(database) {
  const { Reader } = require("mmdb-lib");
  const record = new Reader(database).get("8.8.8.8");

  if (!record || !record.country || record.country.iso_code !== "US")
    throw new Error("GeoIP: the download does not look right");
}

async function update(now) {
  for (const candidate of months(now || new Date())) {
    const database = await download(URL(candidate));

    if (!database) continue;

    check(database);

    const temporary = `${FILE}.${process.pid}.${Date.now()}.tmp`;

    await fs.ensureDir(path.dirname(FILE));
    await fs.writeFile(temporary, database);
    await fs.rename(temporary, FILE);

    console.log(clfdate(), "GeoIP: updated to", candidate);

    return candidate;
  }

  throw new Error("GeoIP: no database for this month or last month");
}

module.exports = { update, months };

if (require.main === module) {
  update()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
