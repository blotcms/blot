var Express = require("express");
var news = new Express.Router();
var Email = require("helper/email");
var parse = require("helper/bodyParser").urlencoded({ extended: false });
var { v4: uuid } = require("uuid");
var config = require("config");
var client = require("models/client");
var gitCommits = require("./tools/git-commits").middleware;
const todo = require("./tools/todo");
var listKey = "newsletter:list";
var moment = require("moment");
var TTL = 60 * 60 * 24; // 1 day in seconds
const astro = require("helper/astro");
const { sidebar } = require("./about");

// calculate the date of the next newsletter
// we send a newsletter on the solstices and equinoxes
// use moment to calculate the next one and return
// the season e.g. "spring" and the time from now until
// the next newsletter, "soon" or e.g. "in 2 months"
const nextNewsletter = () => {
  const now = moment();
  const year = now.year();
  const equinoxesAndSolstices = [...astro(year), ...astro(year + 1)];
  const { season, date } = equinoxesAndSolstices.find(({ date }) => {
    // add padding of a day
    return now.isBefore(date);
  });

  // Under a month away it's "soon", rather than a count of days or weeks
  // that the cached page would soon get wrong; further off, "in 2 months"
  const modifiedFromNow =
    moment(date).diff(now, "months", true) < 1
      ? "soon"
      : moment(date).fromNow();

  return { season, fromNow: modifiedFromNow };
};

news.get("/", gitCommits, loadToDo, function (req, res) {
  res.locals.fullWidth = true;
  // The page is part of About: its pages in the sidebar, this one last
  sidebar(res);
  try {
    res.locals.nextNewsletter = nextNewsletter();
  } catch (e) {
    console.log(e);
  }
  res.render("updates");
});

// The rest of these pages should not be cached
news.use(function (req, res, next) {
  res.header("Cache-Control", "no-cache");
  res.locals.fullWidth = true;
  res.locals.title = "Updates";
  next();
});

news.get("/sign-up", function (req, res) {
  if (!req.query || !req.query.email) return res.redirect(req.baseUrl);
  res.locals.email = req.query.email;
  res.locals.title = "Confirm your subscription";
  res.render("updates/sign-up");
});

news.get("/cancel", function (req, res) {
  res.locals.email = req.query.email;
  res.locals.title = "Cancel your subscription";
  res.render("updates/cancel");
});

function confirmationKey(guid) {
  return "newsletter:confirm:" + guid;
}

function cancellationKey(guid) {
  return "newsletter:cancel:" + guid;
}

// Anyone can ask us to email any address from these forms, so each
// address gets at most one email of each kind per EMAIL_COOLDOWN seconds.
// A throttled request looks the same as a sent one.
var EMAIL_COOLDOWN = 60 * 60; // 1 hour in seconds

async function mayEmail(kind, email) {
  var key = "newsletter:throttle:" + kind + ":" + email;
  var set = await client.set(key, "1", { NX: true, EX: EMAIL_COOLDOWN });
  return set === "OK";
}

function confirmationLink(guid) {
  return "https://" + config.host + "/updates/confirm/" + guid;
}

function cancellationLink(guid) {
  return "https://" + config.host + "/updates/cancel/" + guid;
}

// Removes guid from visible breadcrumbs
news.param("guid", function (req, res, next) {
  res.locals.breadcrumbs = res.locals.breadcrumbs.slice(0, -1);
  next();
});

news.post("/cancel", parse, async function (req, res, next) {
  try {
    var cancel, email, locals;
    var guid = uuid();

    if (!req.body || !req.body.email) {
      throw new Error("No email");
    }

    email = req.body.email.trim().toLowerCase();
    guid = guid.split("-").join("");
    guid = encodeURIComponent(guid);
    cancel = cancellationLink(guid);
    locals = { email: email, cancel: cancel };

    var stat = await client.sIsMember(listKey, email);
    var isSubscribed = !!stat;
    if (!isSubscribed) throw new Error("No subscription found");

    if (await mayEmail("cancel", email)) {
      await client.setEx(cancellationKey(guid), TTL, email);
      await Email.NEWSLETTER_CANCELLATION_CONFIRMATION(null, locals);
    }

    res.redirect("/updates/cancel?email=" + encodeURIComponent(email));
  } catch (err) {
    next(err);
  }
});

news.get("/cancel/:guid", async function (req, res, next) {
  try {
    var guid = decodeURIComponent(req.params.guid);
    var email = await client.get(cancellationKey(guid));

    if (!email) throw new Error("No email");

    var removed = await client.sRem(listKey, email);
    var locals = { email: email };

    res.locals.title = "Subscription cancelled";
    res.locals.email = email;

    if (removed) {
      // Not awaited: the email function logs a failed send
      Email.NEWSLETTER_CANCELLATION_CONFIRMED(null, locals);
    }

    res.locals.title = "Subscription cancelled";
    res.render("updates/cancelled");
  } catch (err) {
    next(err);
  }
});

news.get("/confirm/:guid", async function (req, res, next) {
  try {
    var guid = decodeURIComponent(req.params.guid);
    var email = await client.get(confirmationKey(guid));

    if (!email) throw new Error("No email");

    var added = await client.sAdd(listKey, email);
    var locals = {
      email: email,
      cancel: "https://" + config.host + "/updates/cancel",
    };

    res.locals.title = "Subscription confirmed";
    res.locals.email = email;

    // The first time the user clicks the confirmation
    // link we send out a confirmation email, subsequent
    // clicks they just see the confirmation page.
    if (added) {
      // Not awaited: the email function logs a failed send
      Email.NEWSLETTER_SUBSCRIPTION_CONFIRMED(null, locals);
    }

    res.redirect(req.baseUrl + "/confirmed");
  } catch (err) {
    next(err);
  }
});

news.post("/sign-up", parse, async function (req, res, next) {
  try {
    var confirm, email, locals;
    var guid = uuid();

    if (!req.body || !req.body.contact_gfhkj) {
      throw new Error("No email");
    }

    // honeypot fields
    if (req.body.email || req.body.name) {
      throw new Error("Honeypot triggered");
    }

    email = req.body.contact_gfhkj.trim().toLowerCase();
    guid = guid.split("-").join("");
    guid = encodeURIComponent(guid);
    confirm = confirmationLink(guid);
    locals = { email: email, confirm: confirm };

    if (await mayEmail("sign-up", email)) {
      await client.setEx(confirmationKey(guid), TTL, email);
      await Email.NEWSLETTER_SUBSCRIPTION_CONFIRMATION(null, locals);
    }

    res.redirect("/updates/sign-up?email=" + encodeURIComponent(email));
  } catch (err) {
    next(err);
  }
});

// The TODO file's headlines, in its groups (./tools/todo)
async function loadToDo(req, res, next) {
  try {
    res.locals.todo = (await todo()).map((items) => ({ items }));
  } catch (err) {
    return next(err);
  }
  return next();
}

module.exports = news;
