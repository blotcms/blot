const express = require("express");
const { parse } = require("tldts");
const client = require("../../../models/client");
const email = require("../../../helper/email");

// "Import my site for me": someone enters the address of the site they want
// moved to Blot and the maintainer gets an email to do the import by hand
// (posts, pages, images and the design). One request per blog a day, so a
// double submit or a reload doesn't send the maintainer the same email twice.

const Request = express.Router();

const DAY = 24 * 60 * 60;
const MAX_LENGTH = 500;

const key = (blogID) => "import:request:" + blogID;

// The site's address as a URL, from what was typed: "example.com",
// "www.example.com/blog" or "https://example.com/". Throws when it isn't the
// address of a public site.
function parseSite(input) {
  const raw = String(input || "").trim();

  if (!raw) throw new Error("Please enter the address of your site.");
  if (raw.length > MAX_LENGTH)
    throw new Error("Please enter a shorter address.");

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
  } catch (e) {
    throw new Error("Please enter an address like example.com", { cause: e });
  }

  const { domain, isIp, publicSuffix } = parse(url.hostname);

  if (isIp || !domain || !publicSuffix || url.username || url.password)
    throw new Error("Please enter an address like example.com");

  url.hash = "";
  url.search = "";

  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return url.hostname + path;
}

// The request this blog sent in the last day, if any, for the import page
async function pending(req, res, next) {
  try {
    res.locals.importRequest = await client.get(key(req.blog.id));
  } catch (e) {
    // The page works without it
  }
  next();
}

Request.post("/request", async (req, res) => {
  let site;

  try {
    site = parseSite(req.body && req.body.site);
  } catch (error) {
    return res.message(req.baseUrl, error);
  }

  const sent = await client.set(key(req.blog.id), site, { NX: true, EX: DAY });

  if (sent === null) {
    const previous = await client.get(key(req.blog.id));
    return res.message(
      req.baseUrl,
      "We already have your request to import " +
        (previous || "your site") +
        ". We'll be in touch by email."
    );
  }

  try {
    await email.IMPORT_REQUEST(req.user.uid, {
      requestedSite: site,
      blogID: req.blog.id,
      blogHandle: req.blog.handle,
      // The email shows it in a code span, which a backtick would end
      blogTitle: String(req.blog.title || "").replace(/`/g, "'"),
      blogURL: req.blog.url || "https://" + req.blog.handle,
      replyTo: req.user.email,
    });
  } catch (error) {
    // Let them try again rather than wait a day for an email that never went
    await client.del(key(req.blog.id));
    return res.message(
      req.baseUrl,
      new Error("We couldn't send your request. Please try again.")
    );
  }

  res.message(
    req.baseUrl,
    "Thanks! We'll import " + site + " and email you at " + req.user.email
  );
});

module.exports = Request;
module.exports.pending = pending;
module.exports.parseSite = parseSite;
