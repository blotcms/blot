const { promisify } = require("util");
const express = require("express");
const crypto = require("crypto");
const moment = require("moment");
const config = require("../../../config");
const dashboard = express.Router();
const disconnect = require("../disconnect");
const setup = require("./setup");
const Database = require("../database");
const oauth = require("../util/oauth");
const health = require("../../health");
const client = require("../../../models/client");
const setClient = require("../../util/setClient");
const setupState = require("../util/setupState");
const folderLock = require("../../../sync/lock");
const views = __dirname + "/../views/";
// The setup checklist, on the setup page and the settings page while it runs
const partials = { "onedrive-steps": views + "steps.html" };

const saveSession = (req) => promisify(req.session.save.bind(req.session))();

dashboard.use(async function loadOneDriveAccount(req, res, next) {
  try {
    const account = await Database.get(req.blog.id);

    if (account) {
      res.locals.account = req.account = account;

      if (account.last_sync) {
        res.locals.account.last_sync = moment.utc(account.last_sync).fromNow();
      }
    }
  } catch (err) {
    return next(err);
  }

  next();
});

// A deploy or crash that kills a setup leaves it in the session, which would
// show the checklist's spinners for good. Drops it once nothing runs it. If
// the lock can't be read, the setup is left as it is.
async function dropStoppedSetup(req) {
  if (!req.session.onedrive) return;

  let held;
  try {
    held = (await folderLock.inspect(req.blog.id)).held;
  } catch (err) {
    return;
  }

  if (!setupState.stopped(req.session.onedrive, held)) return;

  delete req.session.onedrive;
  await saveSession(req);
}

// The settings page for a OneDrive account
dashboard.get("/", async function (req, res, next) {
  try {
    await dropStoppedSetup(req);
  } catch (err) {
    return next(err);
  }

  // Ask the person to sign in with Microsoft if they have not yet
  // An account without a folder is a setup that never finished
  const connected = req.account && req.account.folder_id;
  if (!connected && !req.session.onedrive) {
    const query = req.query.setup ? "?setup=true" : "";
    return res.redirect(req.baseUrl + "/setup" + query);
  }

  res.locals.setup = setupState(req.session.onedrive);

  if (req.session.onedrive) {
    res.locals.account = req.session.onedrive;

    if (
      res.locals.blog.status === undefined ||
      res.locals.blog.status.message === "Synced"
    ) {
      res.locals.blog.status = {
        message: "Setting up your folder on OneDrive",
        state: "syncing",
      };
    }

    // The persisted account can still carry an old durable error for the
    // first seconds after a reconnect: a setup running in the session
    // knows better
    if (!health.isPaused(res.locals.blog.health)) {
      delete res.locals.blog.healthIssue;
      res.locals.blog.health = health.syncing();
    }
  }

  const account = res.locals.account;

  if (account.folder !== undefined) {
    const appFolder =
      config.environment === "development" ? "Blot Dev" : "Blot";
    const crumbs = ["OneDrive", "Apps", appFolder, account.folder];

    res.locals.onedriveBreadcrumbs = crumbs.map((name, i) => ({
      name,
      last: i === crumbs.length - 1,
    }));
    res.locals.onedriveUrl = account.folder_url || "https://onedrive.live.com";
  } else {
    res.locals.onedriveBreadcrumbs = [];
  }

  // Both are resolved by signing in again
  if (res.locals.blog.healthIssue) {
    const code = res.locals.blog.healthIssue.code;
    if (
      code === health.CODES.REAUTH_REQUIRED ||
      code === health.CODES.SOURCE_MISSING
    ) {
      res.locals.blog.healthIssue.actionUrl = res.locals.base + "/redirect";
    }
  }

  res.render(views + "index", { partials });
});

// The setup checklist, with a button to sign in
dashboard.get("/setup", function (req, res) {
  renderSetup(req, res);
});

// error is why the last sign-in didn't work
function renderSetup(req, res, error) {
  res.locals.setup = setupState(null, { error });
  res.render(views + "authenticate", { partials });
}

// Redirects the person to Microsoft's sign-in page
dashboard.get("/redirect", async function (req, res, next) {
  try {
    let account = null;

    try {
      account = await Database.get(req.blog.id);
    } catch (err) {
      // Treated as having no account
    }

    // Remember the durable error on the account before it is cleared below,
    // so /authenticate can restore it if the sign-in is cancelled or fails
    req.session.onedrivePriorError = account
      ? {
          error_code: account.error_code,
          error_source: account.error_source,
          error_since: account.error_since,
        }
      : null;

    const state = crypto.randomBytes(24).toString("hex");
    req.session.onedriveState = state;

    await saveSession(req);

    // Clear the error now so a successful reconnect doesn't show it for a
    // few seconds. /authenticate puts it back if the sign-in doesn't work.
    // Only an existing account: a first sign-in must not leave a row behind
    // if the person never finishes it.
    try {
      if (account) await Database.set(req.blog.id, { error_code: 0 });
    } catch (err) {
      // Redirect to Microsoft regardless
    }

    // sameSite must allow the cookie to come back when the OAuth redirect
    // reaches the public site's callback
    res.cookie("blogToAuthenticate", req.blog.handle, {
      domain: "",
      path: "/",
      secure: true,
      httpOnly: true,
      maxAge: 15 * 60 * 1000, // 15 minutes
      sameSite: "Lax",
    });

    res.redirect(
      oauth.authorizeUrl({ redirectUri: oauth.redirectUri(), state })
    );
  } catch (err) {
    next(err);
  }
});

// The person comes back from Microsoft having accepted or refused.
// N.B. This GET mutates and starts the initial upload, so nginx pins it to
// green rather than serving it on blue like other GETs (blot-site.conf).
dashboard.get("/authenticate", function (req, res, next) {
  authenticate(req, res).catch(next);
});

async function authenticate(req, res) {
  const { code, error, state } = req.query;

  const priorError = req.session.onedrivePriorError;
  const expectedState = req.session.onedriveState;
  delete req.session.onedrivePriorError;
  delete req.session.onedriveState;

  // Never rejects: restoring is best effort
  const restorePriorError = async function () {
    if (!priorError) return;

    try {
      // A first connect that fails should not create an account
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

  const stateOK =
    typeof state === "string" &&
    typeof expectedState === "string" &&
    state.length === expectedState.length &&
    crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expectedState));

  if (error || !code || !stateOK) {
    console.log(
      "OneDrive OAuth callback did not return a usable code",
      req.blog.id,
      error,
      stateOK ? "" : "state mismatch"
    );

    delete req.session.onedrive;
    await saveSession(req);
    await restorePriorError();

    return renderSetup(
      req,
      res,
      error === "access_denied"
        ? "You cancelled signing in, so Blot can’t open your folder. Sign in again to connect."
        : "Something went wrong signing in to Microsoft. Sign in again to connect."
    );
  }

  const account = {
    code,
    redirectUri: oauth.redirectUri(),
    preparing: true,
    // So the settings page can tell a setup still starting from one a deploy
    // killed (util/setupState.js's stopped)
    started: Date.now(),
    blog: req.blog,
  };

  req.session.onedrive = account;

  await setClient(req.blog, "onedrive");

  setup(account, req.session).catch(function (failure) {
    console.log("err setting up OneDrive", failure.message);
    restorePriorError();
  });

  // The session must reach the store before the redirect's request reads it
  await saveSession(req);
  res.redirect(req.baseUrl);
}

// Asks before the account is removed from the client's database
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
      "Attempting to disconnect from OneDrive"
    )
    .catch((failure) =>
      console.error("failed to publish onedrive disconnect status", failure)
    );
  delete req.session.onedrive;

  try {
    await disconnect(req.blog.id);
  } catch (err) {
    return next(err);
  }

  next();
});

module.exports = dashboard;
