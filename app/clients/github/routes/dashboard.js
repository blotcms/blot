const express = require("express");
const crypto = require("crypto");
const config = require("../../../config");
const clfdate = require("../../../helper/clfdate");
const parseBody = require("../../../helper/bodyParser").urlencoded({
  extended: false,
});
const setClient = require("../../util/setClient");
const api = require("../api");
const database = require("../database");
const getFolderUrl = require("../getFolderUrl");
const disconnect = require("../disconnect");
const setupState = require("../setup/state");
const repositories = require("../setup/repositories");
const begin = require("../setup/begin");
const transfer = require("../setup/transfer");

// The site's GitHub pages, mounted at /sites/<handle>/sync/github. The
// pages that set a site up are:
//
//   /connect       what connecting does, and a link to GitHub
//   /redirect      sends the person to GitHub, having kept a random state in
//                  their session and the site's handle in a cookie
//   /authenticate  where GitHub's callback (routes/site.js) ends up: checks
//                  the state, trades the code for the person's user token
//                  and keeps it in the session, not the site's record, since
//                  the site isn't connected until a repository is chosen
//   /choose        the repository, then the folder in it (GET), and the
//                  choice (POST), which connects the site and starts the
//                  first transfer
//   /transfer      the choice between the files on GitHub and on Blot when
//                  both have some, and Try again after a failure
//
// req.session.github, while connecting: { state, blogID, started, and once
// signed in user_token, user_token_expires_at, refresh_token,
// refresh_token_expires_at, github_user_id, github_login }. It is dropped
// when a repository is chosen. A message for the next page is
// req.session.githubMessage.
//
// These pages are answered by the serving node when they are GETs and by the
// worker when they are POSTs (proxy/config/http.conf), and only the worker
// may take the folder lock. So no GET starts a transfer: the choose and
// transfer POSTs do, in the background (setup/transfer.js).
const dashboard = express.Router();

const VIEWS = require("path").resolve(__dirname + "/../views") + "/";

// How long a sign in to GitHub may take
const SIGN_IN_MS = 15 * 60 * 1000;

function callbackUrl() {
  return config.protocol + config.host + "/clients/github/authenticate";
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save((failure) => (failure ? reject(failure) : resolve()));
  });
}

// The message left for this page by the one before, once
function takeMessage(req) {
  const message = req.session.githubMessage;
  delete req.session.githubMessage;
  return message;
}

async function sendTo(req, res, path, message) {
  if (message) req.session.githubMessage = message;
  await saveSession(req);
  res.redirect(res.locals.base + path);
}

// The person has signed in, if they have and it is for this site
function pendingFor(req) {
  const pending = req.session.github;
  if (!pending || pending.blogID !== req.blog.id) return null;
  if (Date.now() - pending.started > SIGN_IN_MS) return null;
  return pending;
}

dashboard.use(async function (req, res, next) {
  try {
    req.github = await database.get(req.blog.id);
    next();
  } catch (err) {
    next(err);
  }
});

// The site's page: where it is saved, or the steps while it is set up
dashboard.get("/", async function (req, res, next) {
  try {
    const setup = setupState(req.github);

    if (setup.none) return res.redirect(res.locals.base + "/connect");
    if (setup.choosing) return res.redirect(res.locals.base + "/transfer");

    const record = req.github;

    // The health line's action: the shared partial otherwise links to a
    // /setup page this client doesn't have. Reconnect and Recreate folder
    // connect again; a failed setup's Retry is the Try again on this page.
    const issue = res.locals.blog && res.locals.blog.healthIssue;
    if (issue) {
      issue.actionUrl = needsReconnect({ error: issue.code })
        ? res.locals.base + "/connect"
        : res.locals.base;
    }

    res.locals.setup = setup;
    res.locals.github = {
      owner: record.owner,
      repo: record.repo,
      full_name: record.owner + "/" + record.repo,
      folder: record.path,
      branch: record.branch,
      login: record.github_login,
      url: await getFolderUrl(req.blog.id),
    };

    res.render(VIEWS + "index");
  } catch (err) {
    next(err);
  }
});

// A connected site GitHub has cut off (the App uninstalled or suspended, the
// repository or folder gone, or the person who connected it can no longer
// push to it) connects again through the same steps: /connect, then
// /choose, whose POST claims the folder afresh and saves the new person and
// a cleared error
const RECONNECT_CODES = ["REAUTH_REQUIRED", "SOURCE_MISSING", "ACCESS_LOST"];

function needsReconnect(record) {
  return !!record && RECONNECT_CODES.includes(record.error);
}

dashboard.get("/connect", function (req, res) {
  if (setupState(req.github).complete && !needsReconnect(req.github))
    return res.redirect(res.locals.base);

  res.locals.message = takeMessage(req);
  res.render(VIEWS + "connect");
});

// The same cookie as Dropbox's, naming the site GitHub's redirect to the
// public callback returns to. sameSite is Lax so it comes back with it. The
// callback clears it, so each trip to GitHub sets it again.
function setReturnCookie(req, res) {
  res.cookie("blogToAuthenticate", req.blog.handle, {
    domain: "",
    path: "/",
    secure: true,
    httpOnly: true,
    maxAge: SIGN_IN_MS,
    sameSite: "Lax",
  });
}

// Add repositories on GitHub, from the repository picker: installs the App
// on more repositories, then comes back through /authenticate with the
// session's state
dashboard.get("/install", async function (req, res, next) {
  try {
    const pending = pendingFor(req);
    if (!pending) return await sendTo(req, res, "/connect");

    pending.started = Date.now();
    await saveSession(req);
    setReturnCookie(req, res);

    res.redirect(
      "https://github.com/apps/" +
        encodeURIComponent(config.github.app_slug) +
        "/installations/new?" +
        new URLSearchParams({ state: pending.state })
    );
  } catch (err) {
    next(err);
  }
});

dashboard.get("/redirect", async function (req, res, next) {
  try {
    const state = crypto.randomBytes(16).toString("hex");

    req.session.github = { state, blogID: req.blog.id, started: Date.now() };
    await saveSession(req);

    setReturnCookie(req, res);

    res.redirect(
      "https://github.com/login/oauth/authorize?" +
        new URLSearchParams({
          client_id: config.github.client_id,
          redirect_uri: callbackUrl(),
          state,
        })
    );
  } catch (err) {
    next(err);
  }
});

// Where the public callback sends the person: signing in, or coming back
// from installing the App. A GET answered by the serving node, so it takes
// no folder lock and starts nothing.
dashboard.get("/authenticate", async function (req, res, next) {
  try {
    const { code, state, error } = req.query;
    const pending = pendingFor(req);

    // A code is traded only with the state we sent them out with: without
    // it, anyone could send this browser back with a code for their own
    // GitHub account (login CSRF). A return from GitHub's install screen
    // without a state and without a code only goes on to the repositories,
    // for a person already signed in by this browser a moment ago.
    const stateMatches =
      typeof state === "string" && pending && state === pending.state;
    const bareReturn = state === undefined && !code;
    if (!pending || !(stateMatches || bareReturn)) {
      return await sendTo(
        req,
        res,
        "/connect",
        "Signing in to GitHub didn’t work. Please try again."
      );
    }

    if (error) {
      return await sendTo(
        req,
        res,
        "/connect",
        "You didn’t allow Blot to use GitHub, so nothing was connected."
      );
    }

    if (typeof code !== "string" || !code) {
      // Back from the install screen with nothing new to trade
      if (pending.user_token) return await sendTo(req, res, "/choose");
      return await sendTo(
        req,
        res,
        "/connect",
        "Signing in to GitHub didn’t finish. Please try again."
      );
    }

    let tokens, user;

    try {
      tokens = await api.exchangeCode(code, callbackUrl());
      user = await api.getAuthenticatedUser(tokens.access_token);
    } catch (err) {
      console.error(clfdate(), "GitHub: sign in failed", req.blog.id, err);
      // A page reloaded: its code is used up, but the person is signed in
      if (pending.user_token) return await sendTo(req, res, "/choose");
      return await sendTo(
        req,
        res,
        "/connect",
        "GitHub didn’t accept the sign in. Please try again."
      );
    }

    Object.assign(pending, {
      user_token: tokens.access_token,
      user_token_expires_at: tokens.expires_at,
      refresh_token: tokens.refresh_token,
      refresh_token_expires_at: tokens.refresh_token_expires_at,
      github_user_id: user.id,
      github_login: user.login,
      started: Date.now(),
    });

    await sendTo(req, res, "/choose");
  } catch (err) {
    next(err);
  }
});

// What the picker needs from the person's GitHub account. Resolves to
// { groups }, or to null after sending them back to sign in.
async function loadGroups(req, res) {
  const pending = pendingFor(req);

  try {
    const token = await repositories.freshToken(pending);
    const groups = await repositories.listRepositories(token);
    // A renewed token is kept
    await saveSession(req);
    return { groups, pending };
  } catch (err) {
    if (
      err.code !== "GITHUB_SIGNED_OUT" &&
      err.code !== "GITHUB_UNAUTHORIZED"
    ) {
      throw err;
    }
    await sendTo(
      req,
      res,
      "/connect",
      "You were signed out of GitHub. Please sign in again."
    );
    return null;
  }
}

function chooseLocals(req, res, groups, pending) {
  res.locals.message = takeMessage(req);
  res.locals.login = pending.github_login;
  res.locals.installUrl = res.locals.base + "/install";
  res.locals.groups = groups.filter((group) => group.repositories.length);
  res.locals.noRepositories = !res.locals.groups.length;
}

// Step two of the picker: the folder in a repository
async function renderFolders(req, res, repository, extra = {}) {
  const { wholeTaken, folders } = await repositories.listFolders(
    req.blog.id,
    repository
  );

  res.locals.repository = repository;
  res.locals.wholeTaken = wholeTaken;
  res.locals.folders = folders;
  // The whole repository is the default when it is free
  res.locals.wholeChecked = !wholeTaken;
  Object.assign(res.locals, extra);
  res.render(VIEWS + "folder");
}

dashboard.get("/choose", async function (req, res, next) {
  try {
    if (setupState(req.github).complete && !needsReconnect(req.github))
      return res.redirect(res.locals.base);

    const loaded = await loadGroups(req, res);
    if (!loaded) return;

    const { groups, pending } = loaded;
    chooseLocals(req, res, groups, pending);

    const repository = req.query.repo
      ? repositories.findRepository(groups, req.query.repo)
      : null;

    if (repository) return await renderFolders(req, res, repository);

    if (req.query.repo) {
      res.locals.message = "That repository isn’t available. Choose another.";
    }

    res.render(VIEWS + "choose");
  } catch (err) {
    next(err);
  }
});

dashboard.post("/choose", parseBody, async function (req, res, next) {
  try {
    const loaded = await loadGroups(req, res);
    if (!loaded) return;

    const { groups, pending } = loaded;
    chooseLocals(req, res, groups, pending);

    // Looked up again among what this person's installations include: the
    // form's repository is only a request
    const repository = repositories.findRepository(groups, req.body.repo_id);

    if (!repository) {
      res.status(400);
      res.locals.message = "That repository isn’t available. Choose another.";
      return res.render(VIEWS + "choose");
    }

    const typed = String(req.body.new_folder || "").trim();
    let path;

    try {
      path = database.normalize(typed || req.body.path);
    } catch (err) {
      res.status(400);
      return await renderFolders(req, res, repository, {
        message: "That folder name isn’t valid.",
      });
    }

    try {
      await database.claim(req.blog.id, repository.id, path);
    } catch (err) {
      if (err.code !== "GITHUB_FOLDER_TAKEN" && err.code !== "GITHUB_REPO_BUSY")
        throw err;
      res.status(409);
      return await renderFolders(req, res, repository, {
        message:
          err.code === "GITHUB_REPO_BUSY"
            ? "Another site is being set up on this repository. Try again in a moment."
            : "That folder is used by another site. Choose another.",
      });
    }

    try {
      await setClient(req.blog, "github");

      await database.set(req.blog.id, {
        installation_id: repository.installation_id,
        owner: repository.owner,
        repo: repository.name,
        repo_id: repository.id,
        branch: repository.default_branch,
        path,
        github_user_id: pending.github_user_id,
        github_login: pending.github_login,
        user_token: pending.user_token,
        user_token_expires_at: pending.user_token_expires_at,
        refresh_token: pending.refresh_token,
        refresh_token_expires_at: pending.refresh_token_expires_at,
        preparing: Date.now(),
        choosing: 0,
        error: "",
      });
    } catch (err) {
      // Not left half connected, with a folder claimed and no way to see it
      await database.release(req.blog.id).catch(() => {});
      throw err;
    }

    delete req.session.github;
    await saveSession(req);

    const outcome = await begin(req.blog.id);

    res.redirect(res.locals.base + (outcome === "ask" ? "/transfer" : ""));
  } catch (err) {
    next(err);
  }
});

// Only a site waiting for the person to choose which files to keep
function choosingOnly(req, res, next) {
  if (setupState(req.github).choosing) return next();
  res.redirect(res.locals.base);
}

dashboard.get("/transfer", choosingOnly, function (req, res) {
  res.locals.github = {
    full_name: req.github.owner + "/" + req.github.repo,
    folder: req.github.path,
  };
  res.render(VIEWS + "transfer");
});

dashboard.post(
  "/transfer",
  parseBody,
  choosingOnly,
  async function (req, res, next) {
    try {
      const { direction, cancel } = req.body;

      // Undone: the site is disconnected, and the person starts again. Their
      // sign in goes with the record, so they sign in once more.
      if (cancel) {
        await disconnect(req.blog.id);
        return res.redirect(res.locals.base + "/connect");
      }

      if (direction !== "github" && direction !== "blot") {
        return res.redirect(res.locals.base + "/transfer");
      }

      await database.set(req.blog.id, { choosing: 0, preparing: Date.now() });
      transfer.start(req.blog.id, direction);

      res.redirect(res.locals.base);
    } catch (err) {
      next(err);
    }
  }
);

// Try again after a setup failed: decides what to copy afresh, since the
// failed attempt may have copied some of it
dashboard.post("/transfer/retry", async function (req, res, next) {
  try {
    if (!setupState(req.github).failed) return res.redirect(res.locals.base);

    await database.set(req.blog.id, { preparing: Date.now(), error: "" });
    const outcome = await begin(req.blog.id);

    res.redirect(res.locals.base + (outcome === "ask" ? "/transfer" : ""));
  } catch (err) {
    next(err);
  }
});

dashboard
  .route("/disconnect")
  .get(function (req, res) {
    res.render(VIEWS + "disconnect");
  })
  .post(async function (req, res, next) {
    try {
      await disconnect(req.blog.id);
      res.redirect(res.locals.dashboardBase + "/sync");
    } catch (err) {
      next(err);
    }
  });

module.exports = dashboard;
