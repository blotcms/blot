// Whether a featured site is on Discover, from its /verify/discover
// (app/blog/routes/verify.js): true, false, or null when it doesn't say (it
// didn't answer, or a Blot without that route answered). host is a user-set
// custom domain (blog.domain); fetch it in the sandbox so an internal address
// can't be reached, paced by ./limitedFetch. See app/sandbox/README.md.
const limitedFetch = require("./limitedFetch");

module.exports = async function fetchInDiscover(host) {
  try {
    // A status other than 2xx is an error of the fetch
    const response = await limitedFetch(
      {
        url: "https://" + host + "/verify/discover",
        kind: "text",
        maxBytes: 4096,
        timeoutMs: 15000,
      },
      { label: "featured/fetchInDiscover" }
    );

    const payload = JSON.parse(response.text);

    return typeof payload.inDiscover === "boolean" ? payload.inDiscover : null;
  } catch (error) {
    return null;
  }
};
