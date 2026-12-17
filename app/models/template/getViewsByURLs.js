const key = require("./key");
const client = require("../client");
const { parse } = require("url");
const { parseViewPatterns, resolveView } = require("./viewURLPatterns");

/**
 * Resolve many URLs against a template's views at once.
 *
 * Calling getViewByURL in a loop costs a round trip per URL. This fetches
 * the template's URL patterns once, so the cost does not grow with the number
 * of URLs.
 *
 * @param {string} templateID - The ID of the template.
 * @param {string[]} urls - The URLs to match.
 * @returns {Promise<Array>} viewNames, an array parallel to urls containing a
 *   view name or null.
 */
module.exports = async function getViewsByURLs(templateID, urls) {
  if (!templateID || typeof templateID !== "string") {
    throw new Error("Invalid templateID");
  }

  if (!Array.isArray(urls)) {
    throw new Error("Invalid urls");
  }

  if (!urls.length) return [];

  const entries = parseViewPatterns(
    await client.hGetAll(key.urlPatterns(templateID))
  );

  return urls.map((url) => {
    if (!url || typeof url !== "string") return null;

    const matched = resolveView(entries, parse(url).pathname);

    return matched ? matched.viewName : null;
  });
};
