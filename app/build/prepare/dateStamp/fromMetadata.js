const moment = require("moment");
const formatList = {
  "D/M/YYYY": formats("DMY"),
  "M/D/YYYY": formats("MDY"),
  "YYYY/M/D": formats("YMD"),
};

function fromMetadata(dateString, userFormat) {
  const userFormats = formatList[userFormat] || formatList["M/D/YYYY"];

  if (!dateString) return false;

  let created;
  let strict;
  let strictNormalized;
  let lazyNormalized;

  const normalizedDateString = dateString
    .split(".")
    .join("-")
    .split("/")
    .join("-")
    .split("st")
    .join("")
    .split("nd")
    .join("")
    .split(",")
    .join(" ")
    .split("th")
    .join("")
    .split("rd")
    .join("")
    .split("--")
    .join("-")
    .trim();

  try {
    strictNormalized = moment.utc(normalizedDateString, userFormats, true);
  } catch (e) {}

  try {
    // Blot deliberately supports an RFC 3339-style subset here rather than
    // every ISO 8601 representation. In addition to RFC 3339 timestamps, the
    // enumerated formats accept the same timestamps without a timezone and
    // interpret them as UTC. Date-only, reduced-precision, ordinal-date, and
    // week-date forms are not handled by this parser.
    const rfcNormalized = moment.utc(
      dateString,
      [
        "YYYY-MM-DD[T]HH:mm:ssZ",
        "YYYY-MM-DD[T]HH:mm:ss",
        "YYYY-MM-DD[T]HH:mm:ss.SSSZ",
        "YYYY-MM-DD[T]HH:mm:ss.SSS",
      ],
      true
    );

    if (rfcNormalized.isValid()) {
      return { created: rfcNormalized.valueOf(), adjusted: true };
    }
  } catch (e) {}

  try {
    strictNormalized = moment.utc(normalizedDateString, userFormats, true);
  } catch (e) {}

  try {
    strict = moment.utc(dateString, userFormats, true);
  } catch (e) {}

  try {
    let lazyDate = normalizedDateString;
    if (lazyDate.indexOf("UTC") === -1) lazyDate += " UTC";
    lazyNormalized = moment.utc(Date.parse(lazyDate));
  } catch (e) {}

  if (strict && strict.isValid()) {
    created = strict.valueOf();
  } else if (strictNormalized && strictNormalized.isValid()) {
    created = strictNormalized.valueOf();
  } else if (lazyNormalized && lazyNormalized.isValid()) {
    created = lazyNormalized.valueOf();
  } else {
    created = false;
  }

  return { created, adjusted: false };
}

function formats(dateFormat) {
  const M = ["M", "MM", "MMM"];
  const D = ["D", "DD"];
  const Y = ["YY", "YYYY"];

  const list = [];

  for (const a in M)
    for (const b in D) for (const c in Y) append(M[a], D[b], Y[c]);

  function append(m, d, y) {
    // dateFormat === 'MDY'
    let arr = [m, d, y];

    if (dateFormat === "DMY") arr = [d, m, y];

    if (dateFormat === "YMD") arr = [y, m, d];

    list.push(arr.join("-"));
  }

  return list;
}

module.exports = fromMetadata;
