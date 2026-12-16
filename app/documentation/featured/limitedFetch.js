// sandbox/fetch's one(), paced for the featured sites' lookups (the online
// check, years on Blot and Discover). They all reach the production proxy
// from one address, which allows 6 requests a second (zone general in
// proxy/config/http.conf) and answers 429 beyond that; ten 429s get the
// address banned for half an hour (nginx-429 in config/host/fail2ban). Every
// lookup goes through this one limiter, so a build stays under the limit.
const sandboxFetch = require("../../sandbox/fetch");
const Bottleneck = require("bottleneck");

const limiter = new Bottleneck({
  maxConcurrent: 4,
  minTime: 250, // 4 requests a second at most
});

module.exports = limiter.wrap((request, options) =>
  sandboxFetch.one(request, options)
);
