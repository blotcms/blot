const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");
const createRedisClient = require("../../models/redis");
const pendingTotp = require("./pendingTotp");
const LogInError = require("./logInError");

const client = createRedisClient.createLibraryClient("Two-factor rate limit");

// A six-digit code is easy to guess with enough tries, so they are counted
// per account, not per address: spreading guesses over many addresses
// doesn't help. Ten tries every five minutes is plenty for a person; the
// daily cap stops someone who has the password guessing slowly for weeks.
function limiter(name, windowMs, limit) {
  return rateLimit({
    store: new RedisStore({
      prefix: "rate-limit:log-in-totp:" + name + ":",
      sendCommand: (command, ...args) => client.sendCommand([command, ...args]),
    }),
    windowMs,
    limit,
    keyGenerator: (req) => {
      const pending = pendingTotp.get(req);
      return pending ? pending.uid : ipKeyGenerator(req.ip);
    },
    handler: (req, res, next) => next(new LogInError("TOOMANYTOTP")),
  });
}

module.exports = [
  limiter("short", 5 * 60 * 1000, 10),
  limiter("day", 24 * 60 * 60 * 1000, 30),
];
