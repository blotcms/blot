// The fetch every Dropbox SDK client is given (the SDK's `fetch` option,
// which also covers the access token refresh): Node's built-in fetch.
//
// Node's fetch keeps connections to api.dropboxapi.com and
// content.dropboxapi.com alive between requests by itself, and closes an idle
// one after a few seconds, before Dropbox closes it from its end (downloads
// and listings retry a reset anyway, see retry.js and retryRequest.js).
//
// The SDK was written for node-fetch and reads a download's body with
// node-fetch's res.buffer(), which the built-in Response lacks, so a download
// is given one. The body is read here first, into one buffer as node-fetch
// did: the SDK never handles a rejection from res.buffer(), so a connection
// dropped or a signal aborted part way through the body would otherwise
// leave its promise pending for ever and the rejection unhandled, which
// stops the process (app/index.js). Read here, it rejects this fetch, and
// the SDK passes that on. A download is a successful response with the
// Dropbox-API-Result header; every other response the SDK reads as text.
module.exports = async function fetch(url, options) {
  const res = await globalThis.fetch(url, options);
  if (res.ok && res.headers.has("dropbox-api-result")) {
    const body = Buffer.from(await res.arrayBuffer());
    res.buffer = async () => body;
  }
  return res;
};

// Whether err is the built-in fetch failing to get a whole response: the
// request never got one ("fetch failed": a refused or reset connection, a DNS
// failure, a connect timeout; err.cause.code says which), or the connection
// dropped while the body was read ("terminated"). node-fetch threw a
// FetchError with type "system" for both.
module.exports.isNetworkError = function isNetworkError(err) {
  return (
    err instanceof TypeError &&
    (err.message === "fetch failed" || err.message === "terminated")
  );
};
