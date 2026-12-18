const crypto = require("crypto");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");
const createRedisClient = require("../../models/redis");

const client = createRedisClient.createLibraryClient("Reset rate limit");

const HOUR = 60 * 60 * 1000;

// Each reset email is a message Blot sends to someone's inbox, so requests
// are counted per address asked for and per IP address. Five links an hour
// for one email and thirty requests an hour from one IP address are more
// than a person who has forgotten their password needs.
//
// A request over a limit gets the same answer as any other but sends
// nothing, so the limit doesn't tell anyone whether an account exists. For
// the same reason the RateLimit headers are off.
function limiter(name, limit, keyGenerator) {
  return rateLimit({
    store: new RedisStore({
      prefix: "rate-limit:log-in-reset:" + name + ":",
      sendCommand: (command, ...args) => client.sendCommand([command, ...args]),
    }),
    windowMs: HOUR,
    limit,
    keyGenerator,
    standardHeaders: false,
    legacyHeaders: false,
    handler: (req, res, next) => {
      req.resetLimited = true;
      next();
    },
  });
}

// The address is hashed so the keys don't hold people's email addresses
function emailKey(req) {
  return crypto
    .createHash("sha256")
    .update(
      String((req.body && req.body.email) || "")
        .trim()
        .toLowerCase()
    )
    .digest("hex");
}

const limiters = [
  limiter("ip", 30, (req) => ipKeyGenerator(req.ip)),
  limiter("email", 5, emailKey),
];

// Counts this request against the limits and resolves true if it is over
// one. The IP address comes first, and a request already over its limit is
// not counted against the email, so one address flooding someone's email
// can't use up the resets they are allowed. Call it once per request.
async function isLimited(req, res) {
  for (const middleware of limiters) {
    await new Promise((resolve, reject) =>
      middleware(req, res, (err) => (err ? reject(err) : resolve()))
    );
    if (req.resetLimited === true) return true;
  }

  return false;
}

module.exports = isLimited;
module.exports.limits = { ip: 30, email: 5, windowMs: HOUR };
