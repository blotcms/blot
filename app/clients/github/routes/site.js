const express = require("express");
const crypto = require("crypto");
const config = require("../../../config");
const clfdate = require("../../../helper/clfdate");
const cookieParser = require("cookie-parser");
const events = require("../events");

// The public routes, mounted at /clients/github.
//
// POST /webhook receives every event of the GitHub App, for all its
// installations. The raw body is read as a stream (GitHub's limit is 25 MB;
// more is refused with 413) and its X-Hub-Signature-256 checked against the
// App's webhook secret before anything else: 401 when it is missing or
// wrong, 400 when the body isn't JSON. GitHub gets its 200 before the event
// is handled (events/index.js), so a slow handler can't time the delivery
// out, and a handler's error never reaches GitHub or the process. A push is
// the exception: it is answered once the follow-ups for the sites it touches
// are left in Redis (at most about three seconds), so a process that dies
// before it has synced them doesn't lose the push. The syncs themselves are
// not waited for.
//
// GET /authenticate is where GitHub sends people back after they sign in or
// install the App. It is public and has no session, so it finds the site
// from the blogToAuthenticate cookie that the dashboard's /redirect set (as
// Dropbox's does) and sends the browser on to that site's dashboard page,
// which checks the OAuth state against its session. The same path serves
// both: with "Request user authorization during installation" on, GitHub
// sends people here after installing the App too.
const site = express.Router();

const PASSED_ON = ["code", "state", "installation_id", "setup_action", "error"];

site.get("/authenticate", cookieParser(), function (req, res) {
  const handle = req.cookies && req.cookies.blogToAuthenticate;

  // Opened by hand, or more than 15 minutes after the sign in began
  if (!handle || typeof handle !== "string") return res.redirect("/sites");

  const query = PASSED_ON.filter(
    (name) => typeof req.query[name] === "string" && req.query[name]
  ).map((name) => name + "=" + encodeURIComponent(req.query[name]));

  res.clearCookie("blogToAuthenticate");
  // A same-origin path with everything from the request percent-encoded
  res.redirect(
    "/sites/" +
      encodeURIComponent(handle) +
      "/sync/github/authenticate" +
      (query.length ? "?" + query.join("&") : "")
  );
});

// Exported so specs can lower the limit
const settings = { maxBodyBytes: 25 * 1024 * 1024 };

site.post("/webhook", function (req, res) {
  const length = Number(req.headers["content-length"]);

  if (length > settings.maxBodyBytes) return tooLarge(req, res);

  const chunks = [];
  let size = 0;
  let refused = false;

  req.on("data", function (chunk) {
    if (refused) return;
    size += chunk.length;
    if (size > settings.maxBodyBytes) {
      refused = true;
      chunks.length = 0;
      return tooLarge(req, res);
    }
    chunks.push(chunk);
  });

  req.on("error", function () {
    refused = true;
  });

  req.on("end", function () {
    if (refused) return;

    const body = Buffer.concat(chunks);

    if (!verify(body, req.headers["x-hub-signature-256"])) {
      return res.sendStatus(401);
    }

    let payload;

    try {
      payload = JSON.parse(body.toString("utf8"));
    } catch (e) {
      return res.sendStatus(400);
    }

    const delivery = {
      event: String(req.headers["x-github-event"] || ""),
      delivery: String(req.headers["x-github-delivery"] || ""),
      payload,
    };

    // dispatch never rejects: it logs a handler's error itself
    if (delivery.event === "push") {
      Promise.resolve(events.dispatch(delivery)).then(function () {
        res.sendStatus(200);
      });
    } else {
      res.sendStatus(200);
      events.dispatch(delivery);
    }
  });
});

// Whether header is "sha256=" and the HMAC-SHA256 of body with the webhook
// secret, compared in constant time
function verify(body, header) {
  const secret = config.github.webhook_secret;

  if (!secret || typeof header !== "string" || !header.startsWith("sha256=")) {
    return false;
  }

  const expected = crypto.createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(header.slice("sha256=".length), "hex");

  if (given.length !== expected.length) return false;

  return crypto.timingSafeEqual(given, expected);
}

function tooLarge(req, res) {
  console.log(
    clfdate(),
    "GitHub: webhook body over",
    settings.maxBodyBytes,
    "bytes"
  );
  res.set("Connection", "close");
  // Stop reading the rest once the answer has gone
  res.on("finish", function () {
    req.destroy();
  });
  res.sendStatus(413);
}

module.exports = site;
module.exports.verify = verify;
module.exports.settings = settings;
