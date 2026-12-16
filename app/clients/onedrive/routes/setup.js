const sync = require("../../../sync");
const fetch = require("../util/fetch");
const database = require("../database");
const oauth = require("../util/oauth");
const Graph = require("../util/graph");
const titleToFolder = require("../util/titleToFolder");

const GRAPH = "https://graph.microsoft.com/v1.0";

// Whether err is how a sync stops once its folder lock's signal has aborted
// (sync/seize.js, for a disconnect)
function cancelled(err, signal) {
  if (signal && signal.aborted) return true;
  return !!err && (err.code === "ECANCELED" || err.name === "AbortError");
}

async function graph(method, path, token, signal, body) {
  const res = await fetch(GRAPH + path, {
    method,
    signal,
    headers: Object.assign(
      { Authorization: "Bearer " + token },
      body ? { "Content-Type": "application/json" } : {}
    ),
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!res.ok) {
    const err = new Error("OneDrive answered " + res.status + " to " + path);
    err.status = res.status;
    throw err;
  }

  return res.json();
}

// Trades the code for tokens and reads who signed in
async function getAccount(account, signal) {
  const tokens = await oauth.exchangeCode({
    code: account.code,
    redirectUri: account.redirectUri,
  });
  const profile = await oauth.getProfile(tokens.access_token);

  return Object.assign({}, account, profile, {
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    access_token_expires: Date.now() + (tokens.expires_in || 3600) * 1000,
  });
}

// Copies what the checklist shows onto the session's own object, never the
// tokens, and saves the session
function show(account, session) {
  const pending = session.onedrive;

  if (pending) {
    if (account.email) pending.email = account.email;
    if (typeof account.folder === "string") pending.folder = account.folder;
  }

  session.save();
}

// Whether the site's folder from a previous sign-in with the same Microsoft
// account is still there: then the person's edits in it are kept. Saves the
// new tokens first, since the Graph client reads them from the account.
async function keepFolder(account, signal) {
  const existing = await database.get(account.blog.id);

  if (
    !existing ||
    !existing.folder_id ||
    existing.account_id !== account.account_id
  ) {
    return null;
  }

  await database.set(account.blog.id, {
    email: account.email,
    name: account.name,
    access_token: account.access_token,
    access_token_expires: account.access_token_expires,
    refresh_token: account.refresh_token,
  });

  try {
    const item = await (
      await Graph(account.blog.id, { signal })
    ).request(
      "GET",
      "/me/drive/items/" + encodeURIComponent(existing.folder_id)
    );

    if (!item || item.deleted || !item.folder) return null;
  } catch (err) {
    if (err && err.status === 404) return null;
    throw err;
  }

  return existing;
}

// Makes the site's folder inside the app folder. A name that is taken gets
// renamed by OneDrive, so a reconnect never writes into another folder.
async function createFolder(account, signal) {
  const approot = await graph(
    "GET",
    "/me/drive/special/approot",
    account.access_token,
    signal
  );
  const created = await graph(
    "POST",
    "/me/drive/items/" + approot.id + "/children",
    account.access_token,
    signal,
    {
      name: titleToFolder(account.blog.title),
      folder: {},
      "@microsoft.graph.conflictBehavior": "rename",
    }
  );

  return Object.assign({}, account, {
    approot_id: approot.id,
    folder_id: created.id,
    folder: created.name,
    folder_url: created.webUrl,
  });
}

// Resolves once the setup is finished and the sync has released the folder
// lock, or rejects with why it failed. A disconnect aborts the setup through
// the lock's signal (folder.signal, sync/seize.js).
function setup(account, session) {
  return sync(account.blog.id, async function (folder) {
    const { signal } = folder;
    let cleaned = false;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      console.log("Cleaning up OneDrive setup");
      try {
        delete session.onedrive;
        session.save();
      } catch (e) {
        console.log("Error cleaning up:", e);
      }
    };

    // The lock is released on abort, so a disconnect may drop the account at
    // any moment: stop before writing anything back
    const check = () => {
      if (signal.aborted) throw new Error("OneDrive setup aborted");
    };

    try {
      folder.status("Loading Microsoft account");
      account = await getAccount(account, signal);
      check();
      show(account, session);

      // Signing in again to reconnect: keep the folder and the edits in it
      const kept = await keepFolder(account, signal);
      check();

      if (kept) {
        account = Object.assign({}, account, { folder: kept.folder });
        show(account, session);

        await database.set(account.blog.id, {
          error_code: 0,
          last_sync: Date.now(),
        });

        if (kept.transfer_pending) {
          folder.status("Copying your site’s files to OneDrive");
          await require("../sync/reset-from-blot")(account.blog.id, folder, {
            signal,
          });
        } else {
          await require("../sync").syncBlog(account.blog.id, folder, {
            full: true,
          });
        }
        check();

        try {
          await require("../subscriptions").ensure(account.blog.id);
        } catch (err) {
          console.log("OneDrive subscription failed:", err.message);
        }

        cleanup();
        return;
      }

      folder.status("Creating folder in OneDrive");
      account = await createFolder(account, signal);
      check();
      show(account, session);

      await database.set(account.blog.id, {
        account_id: account.account_id,
        email: account.email,
        name: account.name,
        access_token: account.access_token,
        access_token_expires: account.access_token_expires,
        refresh_token: account.refresh_token,
        approot_id: account.approot_id,
        folder_id: account.folder_id,
        folder: account.folder,
        folder_url: account.folder_url,
        delta_link: "",
        error_code: 0,
        last_sync: Date.now(),
        // Set before the first transfer starts and cleared only when
        // resetFromBlot has uploaded every file: until then OneDrive can't be
        // trusted as the site's source of truth
        transfer_pending: true,
      });

      check();
      folder.status("Copying your site’s files to OneDrive");
      await require("../sync/reset-from-blot")(account.blog.id, folder, {
        signal,
      });
      check();

      // Not fatal: the hourly job creates it again
      try {
        await require("../subscriptions").ensure(account.blog.id);
      } catch (err) {
        console.log("OneDrive subscription failed:", err.message);
      }
    } catch (err) {
      if (cancelled(err, signal)) {
        cleanup();
        throw new Error("OneDrive setup aborted", { cause: err });
      }
      folder.status("Error: " + err.message);
      cleanup();
      throw err;
    }

    cleanup();
  });
}

module.exports = setup;
