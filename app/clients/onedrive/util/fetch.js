// Node's fetch (undici) keeps connections alive between requests on its own.
// A request with a stream body needs duplex: "half"; a response body is a
// web stream (graph.js turns it into a Node stream for its callers).
function fetch(url, options) {
  return fetch.impl(url, options);
}

// Specs replace impl with a mock and put it back afterwards
fetch.impl = async function (url, options = {}) {
  const init =
    options.body && typeof options.body.pipe === "function"
      ? { ...options, duplex: "half" }
      : options;

  try {
    return await globalThis.fetch(url, init);
  } catch (err) {
    // A network failure is "TypeError: fetch failed" with the reason on
    // err.cause: copy its code (ECONNRESET, ENOTFOUND...) to err.code, where
    // node-fetch put it
    if (err && !err.code && err.cause && typeof err.cause.code === "string") {
      err.code = err.cause.code;
    }
    throw err;
  }
};

module.exports = fetch;
