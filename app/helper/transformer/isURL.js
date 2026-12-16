const protocols = ["http:", "https:"];
const Url = require("url");

function isURL(url) {
  if (!url) return false;

  if (url.indexOf("//") === 0) url = "http:" + url;

  let parsed;

  try {
    parsed = Url.parse(url);
  } catch (e) {
    return false;
  }

  if (!parsed.host || !parsed.protocol) return false;

  if (protocols.indexOf(parsed.protocol) === -1) return false;

  return url;
}

module.exports = isURL;
