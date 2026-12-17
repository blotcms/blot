const express = require("express");
const crypto = require("crypto");
const dashboard = express.Router();
const disconnect = require("../disconnect");
const setup = require("./setup");
const config = require("../../../config");
const fetch = require("../util/fetch");
const Database = require("../database");
const health = require("../../health");
const join = require("path").join;
const moment = require("moment");
const { Dropbox } = require("dropbox");
const views = __dirname + "/../views/";
// The setup checklist, on the setup page and the settings page while it runs
const partials = { "dropbox-steps": views + "steps.html" };
const client = require("../../../models/client");
const setClient = require("../../util/setClient");
const setupState = require("../util/setupState");
const folderLock = require("../../../sync/lock");

dashboard.use(async function loadDropboxAccount(req, res, next) {
  try {
    const account = await Database.get(req.blog.id);

    if (account) {
      const last_sync = account.last_sync;

      res.locals.account = req.account = account;

      if (last_sync) {
        res.locals.account.last_sync = moment.utc(last_sync).fromNow();
      }
    }
  } catch (err) {
    return next(err);
  }

  next();
});

// A deploy or crash that kills a setup leaves it in the session, which would
// show the checklist's spinners for good and hide the health issue's action
// (such as Retry transfer). Drops it once nothing runs it. If the lock can't
// be read, the setup is left as it is.
async function dropStoppedSetup(req) {
  if (!req.session.dropbox) return;

  let held;
  try {
    held = (await folderLock.inspect(req.blog.id)).held;
  } catch (err) {
    return;
  }

  if (!setupState.stopped(req.session.dropbox, held)) return;

  delete req.session.dropbox;
  await new Promise((resolve) => req.session.save(() => resolve()));
}

// The settings page for a Dropbox account
dashboard.get("/", async function (req, res, next) {
  try {
    await dropStoppedSetup(req);
  } catch (err) {
    return next(err);
  }

  // Ask to user to authenticate with Dropbox if they have not yet
  if (!req.account && !req.session.dropbox) {
    let query = "";
    if (req.query.setup) query = "?setup=true";
    return res.redirect(req.baseUrl + "/setup" + query);
  }

  res.locals.setup = setupState(req.session.dropbox);

  if (req.session.dropbox) {
    res.locals.account = req.session.dropbox;
    // Just in case we haven't acquired the sync lock
    // the first time this page is loaded, we set the
    // state of the blog to syncing...
    if (
      res.locals.blog.status === undefined ||
      res.locals.blog.status.message === "Synced"
    ) {
      res.locals.blog.status = {
        message: "Setting up your folder on Dropbox",
        state: "syncing",
      };
    }

    // getBlogHealth (dashboard/util/load-blog.js) already read this blog's
    // health before this route ran, straight from the persisted account
    // row - which, right after a fresh connect/reconnect, can still carry
    // the old durable error (e.g. REAUTH_REQUIRED) for the first few
    // seconds, until setup() (routes/setup/index.js) gets far enough to
    // clear error_code. We know better here: a session-tracked setup is
    // actively running, so show it as syncing instead of a stale error.
    if (!health.isPaused(res.locals.blog.health)) {
      delete res.locals.blog.healthIssue;
      res.locals.blog.health = health.syncing();
    }
  }

  let dropboxBreadcrumbs = [];
  let folder;

  if (res.locals.account.folder !== undefined) {
    if (res.locals.account.full_access) {
      folder = res.locals.account.folder;
    } else {
      folder = join("Apps", "Blot", res.locals.account.folder);
    }

    const folderSegments = folder.split("/").filter(Boolean);

    // https://www.dropbox.com/home/<path> opens a folder in the Dropbox web
    // app; the path mirrors the same folder path within the user's Dropbox
    // used above, so it's built from the same segments (percent-encoded,
    // since a blog's folder name is user-chosen).
    res.locals.dropboxUrl =
      "https://www.dropbox.com/home" +
      (folderSegments.length
        ? "/" + folderSegments.map(encodeURIComponent).join("/")
        : "");

    dropboxBreadcrumbs = folderSegments.map(function (name) {
      return { name: name };
    });

    // Full access to the root of Dropbox has no path segments after
    // stripping the "Dropbox" crumb - fall back to naming it so the
    // folder line still has something to show next to the icon.
    if (!dropboxBreadcrumbs.length) {
      dropboxBreadcrumbs = [{ name: "Dropbox" }];
    }

    dropboxBreadcrumbs[dropboxBreadcrumbs.length - 1].last = true;
  }

  res.locals.dropboxBreadcrumbs = dropboxBreadcrumbs;

  // REAUTH_REQUIRED and SOURCE_MISSING are both resolved by sending the
  // user through Dropbox's OAuth flow again (setup() recreates the folder
  // afterwards if it's missing, for either access mode - see createFolder.js).
  // Point the health action straight at /redirect instead of the generic
  // /setup interstitial, so clicking it doesn't require clicking through
  // an explanation of something that's already happened before. Preserve
  // the account's existing access mode - full_access selects a different
  // Dropbox OAuth app (see redirectToDropbox below), so getting this wrong
  // would silently switch the user's permission level.
  if (res.locals.blog.healthIssue) {
    const issueCode = res.locals.blog.healthIssue.code;
    if (
      issueCode === health.CODES.REAUTH_REQUIRED ||
      issueCode === health.CODES.SOURCE_MISSING
    ) {
      res.locals.blog.healthIssue.actionUrl =
        res.locals.base +
        "/redirect" +
        (res.locals.account && res.locals.account.full_access
          ? "?full_access=true"
          : "");
    }
  }

  res.render(views + "index", { partials });
});

// Explains to the user what will happen when they authenticate
// then provides them with a link to the dropbox redirect
dashboard.get("/setup", function (req, res) {
  renderSetup(req, res);
});

// The setup page's checklist: the person signs in, with Blot's
// steps waiting. error is why the last sign-in didn't work
function renderSetup(req, res, error) {
  res.locals.setup = setupState(null, {
    fullAccess: !!(req.account && req.account.full_access),
    error,
  });
  res.render(views + "authenticate", { partials });
}

// Allows the user to choose a new Dropbox account to connect
// then provides them with a link to the dropbox redirect
dashboard.get("/edit", function (req, res) {
  res.render(views + "edit");
});

// Redirects the user to the OAuth page on Dropbox.com
dashboard.get("/redirect", async function (req, res, next) {
  try {
    let account = null;

    try {
      account = await Database.get(req.blog.id);
    } catch (err) {
      // Treated as having no account
    }

    // Remember whatever durable error is on the account right now, before
    // we optimistically clear it below. If the user cancels on Dropbox's
    // page (or the token exchange otherwise fails) /authenticate restores
    // this instead of leaving the blog looking healthy with a half-done
    // reconnect. Only a successful new token should actually clear it for
    // real - see the comment on /authenticate.
    req.session.dropboxPriorError = account
      ? {
          error_code: account.error_code,
          error_source: account.error_source,
          error_since: account.error_since,
        }
      : null;

    // The callback trades a code only when it comes back with this state,
    // for this site, so nobody else can send this browser back with a code
    // for their own Dropbox account
    req.session.dropboxState = {
      state: crypto.randomBytes(24).toString("hex"),
      blogID: req.blog.id,
      fullAccess: !!req.query.full_access,
    };
  } catch (err) {
    return next(err);
  }

  req.session.save(async function () {
    try {
      // Clear the durable error now, before the user ever leaves for
      // Dropbox, instead of waiting for setup() to get through
      // getAccount()/createFolder() (real network round trips) after they
      // come back. That gap is exactly what showed the old REAUTH_REQUIRED
      // error for a few seconds after a successful reconnect - clearing it
      // here removes the race instead of papering over it downstream.
      // error_source/error_since clear too - see database.js. dropboxPriorError
      // above is how we undo this if the round trip doesn't end up succeeding.
      try {
        await Database.set(req.blog.id, { error_code: 0 });
      } catch (err) {
        // Redirect to Dropbox regardless
      }

      await redirectToDropbox(req, res, req.session.dropboxState);
    } catch (err) {
      next(err);
    }
  });
});

async function redirectToDropbox(req, res, pending) {
  let redirectUri, key, secret;

  const redirectHost =
    config.environment === "development"
      ? config.webhooks.relay_host
      : config.host;

  redirectUri =
    req.protocol + "://" + redirectHost + "/clients/dropbox/authenticate";

  // It's important that sameSite is set to false so the
  // cookie is exposed to us when OAUTH redirect occurs
  res.cookie("blogToAuthenticate", req.blog.handle, {
    domain: "",
    path: "/",
    secure: true,
    httpOnly: true,
    maxAge: 15 * 60 * 1000, // 15 minutes
    sameSite: "Lax",
  });

  if (pending.fullAccess) {
    key = config.dropbox.full.key;
    secret = config.dropbox.full.secret;
    redirectUri += "?full_access=true";
  } else {
    key = config.dropbox.app.key;
    secret = config.dropbox.app.secret;
  }

  const dbconfig = {
    fetch,
    clientId: key,
    clientSecret: secret,
  };

  const dbx = new Dropbox(dbconfig);

  // redirectUri, state, response type, token access type, scopes,
  // include granted scopes, PKCE
  const authUrl = await dbx.auth.getAuthenticationUrl(
    redirectUri,
    pending.state,
    "code",
    "offline",
    null,
    "none",
    false
  );

  res.writeHead(302, { Location: authUrl });
  res.end();
}

// Explains to the user what happens when they change the
// permission they grant to Blot per access to their Dropbox
dashboard.get("/permission", function (req, res) {
  res.render(views + "permission");
});

// This route recieves the user back from
// Dropbox when they have accepted or denied
// the request to access their folder.
// N.B. This GET mutates and starts the initial upload, so nginx pins it to
// green rather than serving it on blue like other GETs (blot-site.conf).
dashboard.get("/authenticate", function (req, res, next) {
  authenticate(req, res, next).catch(next);
});

async function authenticate(req, res, next) {
  // the user has reloaded this page
  // if (req.session.dropbox && req.session.dropbox.preparing === true) {
  //   console.log('here, redirecting cause of session');
  //   return res.redirect(req.baseUrl);
  // }

  const { code, error, state } = req.query;

  // /redirect stashed whatever durable error was on the account before it
  // optimistically cleared error_code to 0 (see the comment there). Unless
  // the token exchange below actually succeeds, we put it back - otherwise
  // a cancelled or failed reconnect would leave the blog reporting healthy.
  const priorError = req.session.dropboxPriorError;
  delete req.session.dropboxPriorError;

  // The state /redirect sent the person out with, used once
  const pending = req.session.dropboxState;
  delete req.session.dropboxState;

  // Never rejects: restoring is best effort
  const restorePriorError = async function () {
    if (!priorError) return;

    try {
      // Only restore onto an account that actually exists - a first-time
      // connect that gets cancelled/fails should not create one.
      const account = await Database.get(req.blog.id);
      if (!account) return;

      await Database.set(req.blog.id, {
        error_code: priorError.error_code,
        error_source: priorError.error_source,
        error_since: priorError.error_since,
      });
    } catch (err) {
      // Nothing more can be done
    }
  };

  // A code is traded only with the state this browser was sent out with,
  // for this site: without it, anyone could send the browser back with a
  // code for their own Dropbox account and the site would sync to it
  const stateOK =
    !!pending &&
    pending.blogID === req.blog.id &&
    typeof state === "string" &&
    typeof pending.state === "string" &&
    sameState(state, pending.state);

  // The user pressed "Cancel" on Dropbox's authorization page (error is
  // usually access_denied), or Dropbox otherwise sent us back without a
  // code or with the wrong state. Either way there's no token to exchange,
  // so don't call setup() at all - that would just fail deep inside
  // getAccount() with nothing shown to the user.
  if (error || !code || !stateOK) {
    console.log(
      "Dropbox OAuth callback did not return a usable code",
      req.blog.id,
      error,
      stateOK ? "" : "state mismatch"
    );

    delete req.session.dropbox;

    return req.session.save(function () {
      restorePriorError()
        .then(function () {
          renderSetup(
            req,
            res,
            error === "access_denied"
              ? "You cancelled signing in, so Blot can’t open your folder. Sign in again to connect."
              : "Something went wrong signing in to Dropbox. Sign in again to connect."
          );
        })
        .catch(next);
    });
  }

  const redirectHost =
    config.environment === "development"
      ? config.webhooks.relay_host
      : config.host;

  let redirectUri =
    req.protocol + "://" + redirectHost + "/clients/dropbox/authenticate";

  // Whether the person asked for full access is what /redirect stored, so
  // the token is traded with the same app it was granted to
  if (pending.fullAccess) {
    redirectUri += "?full_access=true";
  }

  const account = {
    code,
    redirectUri,
    full_access: pending.fullAccess,
    preparing: true,
    // So the settings page can tell a setup still starting from one a deploy
    // killed (util/setupState.js's stopped)
    started: Date.now(),
    blog: req.blog,
  };

  // this the first time the user has visited this page
  req.session.dropbox = account;

  await setClient(req.blog, "dropbox");

  setup(account, req.session).catch(function (err) {
    console.log("err setting up", err);
    // The code Dropbox gave us didn't actually lead to a working
    // account (expired/reused code, a Dropbox API error, etc). Put
    // back whatever durable error was there before /redirect cleared
    // it, for the same reason a cancelled authorization does above.
    restorePriorError();
  });

  // req.session.dropbox above must actually reach the session store
  // before the browser's next request (the redirect target below) can
  // see it - otherwise that request's own session read can race the
  // save from this one and come back without it, showing the stale
  // pre-reconnect error for a render or two until a later request
  // catches up. res.redirect() doesn't wait for that on its own.
  req.session.save(function () {
    res.redirect(req.baseUrl);
  });
}

// Compares in constant time. timingSafeEqual throws on buffers of different
// lengths, which a state with multibyte characters could otherwise reach
function sameState(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Will remove the Dropbox account from the client's database
// and revoke the token if needed.
dashboard.get("/disconnect", function (req, res) {
  res.render(views + "disconnect");
});

dashboard.post("/disconnect", async function (req, res, next) {
  if (!req.blog.client) {
    return res.redirect(res.locals.dashboardBase + "/sync");
  }

  client
    .publish(
      "sync:status:" + req.blog.id,
      "Attempting to disconnect from Dropbox"
    )
    .catch((err) =>
      console.error("failed to publish dropbox disconnect status", err)
    );
  delete req.session.dropbox;

  try {
    await disconnect(req.blog.id);
  } catch (err) {
    return next(err);
  }

  next();
});

module.exports = dashboard;
