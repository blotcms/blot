const Express = require("express");
const news = new Express.Router();
const Email = require("../helper/email");
const parse = require("../helper/bodyParser").urlencoded({ extended: false });
const { v4: uuid } = require("uuid");
const config = require("../config");
const client = require("../models/client");
const gitCommits = require("./tools/git-commits").middleware;
const todo = require("./tools/todo");
const newsletter = require("./newsletter");
const listKey = newsletter.LIST;
const moment = require("moment");
const TTL = 60 * 60 * 24; // 1 day in seconds
const astro = require("../helper/astro");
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
  // As the documentation's GET handler for /updates sets them, for the
  // pages rendered in reply to a POST
  res.locals.mainClass = "home-content";
  res.locals.hidebreadcrumbs = true;
  next();
});

// Without a form submission there is nothing to confirm
news.get("/sign-up", function (req, res) {
  res.redirect(req.baseUrl);
});

news.get("/cancel", function (req, res) {
  res.locals.title = "Cancel your subscription";
  res.render("updates/cancel");
});

function confirmationKey(guid) {
  return "newsletter:confirm:" + guid;
}

// Links in cancellation emails sent before each subscriber had a token
// lasted a day (TTL). Remove this once they have all expired.
function cancellationKey(guid) {
  return "newsletter:cancel:" + guid;
}

// Anyone can ask us to email any address from these forms, so each
// address gets at most one email of each kind per EMAIL_COOLDOWN seconds.
// A throttled request looks the same as a sent one.
const EMAIL_COOLDOWN = 60 * 60; // 1 hour in seconds

async function mayEmail(kind, email) {
  const key = "newsletter:throttle:" + kind + ":" + email;
  const set = await client.set(key, "1", { NX: true, EX: EMAIL_COOLDOWN });
  return set === "OK";
}

function confirmationLink(guid) {
  return "https://" + config.host + "/updates/confirm/" + guid;
}

// Removes guid from visible breadcrumbs
news.param("guid", function (req, res, next) {
  res.locals.breadcrumbs = res.locals.breadcrumbs.slice(0, -1);
  next();
});

// The pages after each form are rendered in reply to the POST rather than
// reached by a redirect, so the address never goes into a URL (and from
// there into the access log).
news.post("/cancel", parse, async function (req, res, next) {
  try {
    if (!req.body || !req.body.email) {
      throw new Error("No email");
    }

    const email = req.body.email.trim().toLowerCase();

    // The reply is the same whether or not the address is subscribed, so
    // the form can't be used to find out who is, neither by the page
    // or by how long it takes: the throttle is taken for every address
    // and the email is not awaited (the email function logs a failed send)
    const mayCancel = await mayEmail("cancel", email);
    if ((await client.sIsMember(listKey, email)) && mayCancel) {
      const cancel = await newsletter.unsubscribeLink(email);
      Email.NEWSLETTER_CANCELLATION_CONFIRMATION(null, {
        email: email,
        cancel: cancel,
      });
    }

    res.locals.title = "Cancel your subscription";
    res.locals.email = email;
    res.render("updates/cancel");
  } catch (err) {
    next(err);
  }
});

async function emailForCancelLink(guid) {
  return (
    (await newsletter.emailFor(guid)) ||
    (await client.get(cancellationKey(guid)))
  );
}

// Opening the link only asks: mail scanners follow links in emails, and
// they must not cancel a subscription. The button posts back here.
news.get("/cancel/:guid", async function (req, res, next) {
  try {
    res.locals.title = "Cancel your subscription";
    res.locals.email = await emailForCancelLink(req.params.guid);
    res.render("updates/unsubscribe");
  } catch (err) {
    next(err);
  }
});

// The button above, and the one-click unsubscribe of RFC 8058, which mail
// apps send to the List-Unsubscribe link with List-Unsubscribe=One-Click
news.post("/cancel/:guid", parse, async function (req, res, next) {
  try {
    const guid = req.params.guid;
    const email = await emailForCancelLink(guid);

    if (!email) {
      res.locals.title = "Cancel your subscription";
      return res.render("updates/unsubscribe");
    }

    const removed = await newsletter.unsubscribe(email);
    await client.del(cancellationKey(guid));

    if (removed) {
      // Not awaited: the email function logs a failed send
      Email.NEWSLETTER_CANCELLATION_CONFIRMED(null, { email: email });
    }

    res.locals.title = "Subscription cancelled";
    res.locals.email = email;
    res.render("updates/cancelled");
  } catch (err) {
    next(err);
  }
});

news.get("/confirm/:guid", async function (req, res, next) {
  try {
    const guid = decodeURIComponent(req.params.guid);
    const email = await client.get(confirmationKey(guid));

    if (!email) throw new Error("No email");

    const added = await client.sAdd(listKey, email);

    // The first time the user clicks the confirmation
    // link we send out a confirmation email, subsequent
    // clicks they just see the confirmation page.
    if (added) {
      const cancel = await newsletter.unsubscribeLink(email);
      // Not awaited: the email function logs a failed send
      Email.NEWSLETTER_SUBSCRIPTION_CONFIRMED(null, {
        email: email,
        cancel: cancel,
      });
    }

    res.redirect(req.baseUrl + "/confirmed");
  } catch (err) {
    next(err);
  }
});

news.post("/sign-up", parse, async function (req, res, next) {
  try {
    let guid = uuid();

    if (!req.body || !req.body.contact_gfhkj) {
      throw new Error("No email");
    }

    // honeypot fields
    if (req.body.email || req.body.name) {
      throw new Error("Honeypot triggered");
    }

    const email = req.body.contact_gfhkj.trim().toLowerCase();
    guid = guid.split("-").join("");
    guid = encodeURIComponent(guid);
    const confirm = confirmationLink(guid);
    const locals = { email: email, confirm: confirm };

    if (await mayEmail("sign-up", email)) {
      await client.setEx(confirmationKey(guid), TTL, email);
      await Email.NEWSLETTER_SUBSCRIPTION_CONFIRMATION(null, locals);
    }

    res.locals.title = "Confirm your subscription";
    res.locals.email = email;
    res.render("updates/sign-up");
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
