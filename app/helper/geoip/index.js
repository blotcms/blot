// The country an IP address is in, as a two-letter code ("SE"), or null.
// Used only to suggest a currency (dashboard/sign-up/currency): nothing about
// the visitor is stored.
//
// The data is DB-IP's free IP to Country Lite database (https://db-ip.com),
// licensed CC BY 4.0, which asks for the credit on the privacy page.
// scheduler/geoip.js downloads it each month into the data directory. Each
// process reads it the first time it is asked (about 8 MB), then checks
// hourly whether a newer file has replaced it. Without the file, or for an
// address it doesn't know, it answers null.
const fs = require("fs");
const path = require("path");
const config = require("../../config");
const clfdate = require("../clfdate");

const FILE = path.join(config.data_directory, "geoip", "dbip-country.mmdb");

const RECHECK_MS = 60 * 60 * 1000;

let reader = null;
let loadedMtime = 0;
let checkedAt = 0;

function load() {
  const now = Date.now();

  if (checkedAt && now - checkedAt < RECHECK_MS) return reader;

  checkedAt = now;

  try {
    const { mtimeMs } = fs.statSync(FILE);

    if (mtimeMs !== loadedMtime) {
      // Required here, so processes that never look up a country never
      // load it
      const { Reader } = require("mmdb-lib");
      reader = new Reader(fs.readFileSync(FILE));
      loadedMtime = mtimeMs;
    }
  } catch (err) {
    if (err.code !== "ENOENT")
      console.error(clfdate(), "GeoIP: could not load", FILE, err.message);
  }

  return reader;
}

function country(ip) {
  if (typeof ip !== "string" || !ip) return null;

  const database = load();

  if (!database) return null;

  try {
    const record = database.get(ip.replace(/^::ffff:/, ""));
    const code = record && record.country && record.country.iso_code;
    return typeof code === "string" ? code.toUpperCase() : null;
  } catch (err) {
    // Not an IP address
    return null;
  }
}

// For specs: forget the loaded file
function _reset() {
  reader = null;
  loadedMtime = 0;
  checkedAt = 0;
}

module.exports = { country, FILE, _reset };
