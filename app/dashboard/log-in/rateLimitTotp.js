const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");
const createRedisClient = require("models/redis");
const pendingTotp = require("./pendingTotp");
const LogInError = require("./logInError");

const client = createRedisClient.createLibraryClient("Two-factor rate limit");

// A six-digit code is easy to guess with enough tries, so they are counted
// per account, not per address: spreading guesses over many addresses
// doesn't help
module.exports = rateLimit({
  store: new RedisStore({
    prefix: "rate-limit:log-in-totp:",
    sendCommand: (command, ...args) => client.sendCommand([command, ...args]),
  }),
  windowMs: 5 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => {
    const pending = pendingTotp.get(req);
    return pending ? pending.uid : ipKeyGenerator(req.ip);
  },
  handler: (req, res, next) => next(new LogInError("TOOMANYTOTP")),
});
