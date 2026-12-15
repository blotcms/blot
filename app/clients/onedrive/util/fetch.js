const https = require("https");
const nodeFetch = require("node-fetch");

// node-fetch v2 sends "Connection: close" without an agent, so every request
// would pay for a new TLS handshake. An idle socket closes after 15 s, before
// Microsoft closes it from its end.
const agent = new https.Agent({ keepAlive: true, timeout: 15 * 1000 });

function fetch(url, options) {
  return fetch.impl(url, options);
}

// Specs replace impl with a mock and put it back afterwards
fetch.impl = function (url, options) {
  return nodeFetch(url, { agent, ...options });
};

fetch.agent = agent;

module.exports = fetch;
