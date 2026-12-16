// href is a link in a post, so its page is fetched and read in the sandbox
// (sandbox/fetch, kind "html", extraction "link-card"): Node never parses what
// the remote server sent, and the jail's egress filter keeps the request off
// internal addresses. What comes back is a small structure of capped text and
// http(s) URLs.
const sandboxFetch = require("../../../sandbox/fetch");

const { REQUEST_TIMEOUT } = require("./constants");

// Resolves with the extraction, or null if the page couldn't be read
async function fetchPage(href) {
  try {
    const { extracted } = await sandboxFetch.one(
      {
        url: href,
        kind: "html",
        extract: "link-card",
        // The head of a long page holds its metadata
        truncate: true,
        timeoutMs: REQUEST_TIMEOUT,
        headers: { userAgent: "Blot Link Cards (+https://blot.im)" },
      },
      { label: "linkCards/page" }
    );
    return extracted || null;
  } catch (err) {
    return null;
  }
}

module.exports = { fetchPage };
