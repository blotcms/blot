// Which protocols the public servers speak besides HTTP/1.1. The generated
// config (server.conf, http.conf) and the proxy e2e checks both read this, so
// flipping a value here changes what is served and what CI expects together.
//
// Both were off on nginx 1.31.8 (#2789) for HTTP/2 and HTTP/3 advisories that
// nginx 1.31.9 fixed (CVE-2026-123007, CVE-2026-123633, CVE-2026-121810), and
// came back on with OpenResty 1.31.9.1. Turn one off again if a new nginx
// advisory reaches it; see proxy/SECURITY.md.
module.exports = {
  http2: true,
  http3: true,
};
