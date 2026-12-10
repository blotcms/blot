const express = require("express");
const folder = require("storage/folder");
const folderPath = require("dashboard/util/folder-path");
const destinations = require("./destination");
const place = require("./place");

// Adding an import's files to a folder of the site (#3189), in the
// dashboard: the choice on every importer's form, the Add to my folder page
// for a finished import, the conflicts page, and cancelling. The work itself
// is place.js.

const Folder = express.Router();

// The importers whose form has the choice, and the folder each suggests
const LABELS = {
  arena: "Are.na",
  "bear-blog": "Bear Blog",
  buttondown: "Buttondown",
  blogger: "Blogger",
  "day-one": "Day One",
  feed: "Feed",
  "dev-to": "DEV",
  flickr: "Flickr",
  hashnode: "Hashnode",
  ghost: "Ghost",
  goodreads: "Goodreads",
  instagram: "Instagram",
  threads: "Threads",
  letterboxd: "Letterboxd",
  linkedin: "LinkedIn",
  medium: "Medium",
  "movable-type": "Movable Type",
  squarespace: "Squarespace",
  substack: "Substack",
  tumblr: "Tumblr",
  "tumblr-export": "Tumblr export",
  wordpress: "WordPress",
  "write-as": "Write.as",
  x: "X",
};

// The first level of the site's folder, for the picker's suggestions
async function topLevel(blogID) {
  try {
    return (await folderPath.directories(blogID, "/")).map(
      (name) => "/" + name
    );
  } catch (err) {
    console.error("Import: could not list the folder", blogID, err);
    return [];
  }
}

// The folder suggested for an import. A site with nothing in its folder
// gets the import at its root, anything else a folder named after the
// source, so the import doesn't land among the site's own files.
async function suggestion(blogID, label, options) {
  if (!label) return "/";
  if (options && options.length) return "/" + label;
  try {
    return (await folder.listNames(blogID, "/")).length ? "/" + label : "/";
  } catch (err) {
    return "/";
  }
}

// The source's name starts an import's ID ("WordPress-<time>.<hex>")
function labelOf(importID) {
  return importID.slice(0, importID.lastIndexOf("-")) || null;
}

// The form's fields, for destinations.parse. A blank folder field means the
// folder suggested there, not the site's root, which has to be typed as /.
async function fields(req, label) {
  const body = { ...(req.body || {}) };
  if (body.destination === "folder" && !String(body.folder || "").trim())
    body.folder = await suggestion(req.blog.id, label);
  return body;
}

async function pickerLocals(req, res, { label, value }) {
  const options = await topLevel(req.blog.id);
  const suggested = await suggestion(req.blog.id, label, options);

  return {
    id: "import-folder",
    name: "folder",
    label: "Folder",
    value: value || suggested,
    placeholder: suggested,
    foldersURL: res.locals.base + "/folders",
    defaultPath: suggested,
    missingMessage: "This folder will be created",
    options,
  };
}

function form(slug) {
  return async function (req, res, next) {
    try {
      res.locals.importDestination = await pickerLocals(req, res, {
        label: LABELS[slug],
      });
      next();
    } catch (err) {
      next(err);
    }
  };
}

// Reads the choice from an importer's form, for init(). An upload the
// request brought is removed once the response is sent (dashboard/util/
// multipart), since no job took it.
function choice(slug) {
  return async function (req, res, next) {
    try {
      req.importDestination = destinations.parse(
        await fields(req, LABELS[slug])
      );
    } catch (err) {
      return res.message(req.baseUrl + "/" + slug, err);
    }
    next();
  };
}

for (const slug of Object.keys(LABELS)) {
  Folder.get("/" + slug, form(slug));
  Folder.post("/" + slug, choice(slug));
}

// Imports whose adding is being started or run by this process. The proxy
// sends every /import request to one process, so this stops a double
// submit starting two runs between the check and the run taking its lease.
const busy = new Set();
const BUSY = "This import is still being added";

// Claims the import for a run, or returns false when it can't start
async function claim(req) {
  if (busy.has(req.importDirectory)) return false;
  busy.add(req.importDirectory);
  if (await ready(req)) return true;
  busy.delete(req.importDirectory);
  return false;
}

// Runs a placement in the background; the list shows how it goes
async function start(req, options) {
  try {
    await place.place({
      blog: req.blog,
      importDirectory: req.importDirectory,
      importID: req.params.importID,
      ...options,
    });
  } catch (err) {
    if (!(err instanceof place.PlaceError))
      console.error("Import: could not add to the folder", err);
  } finally {
    busy.delete(req.importDirectory);
  }
}

async function ready(req) {
  return (await place.startable(req.importDirectory)) === null;
}

// Add to my folder: for a finished import, or one whose adding stopped
Folder.route("/folder/:importID")
  .get(async function (req, res, next) {
    try {
      if (!(await ready(req))) return res.redirect(req.baseUrl);
      const previous = await place.readState(req.importDirectory);
      if (previous && previous.state === "done")
        return res.redirect(req.baseUrl);
      res.locals.breadcrumbs.add("Add to my folder", "folder");
      res.locals.importID = req.params.importID;
      res.locals.importDestination = await pickerLocals(req, res, {
        label: labelOf(req.params.importID),
        value: previous && previous.path,
      });
      res.render("dashboard/import/folder");
    } catch (err) {
      next(err);
    }
  })
  .post(async function (req, res, next) {
    try {
      const here = req.baseUrl + "/folder/" + req.params.importID;
      let destination;
      try {
        req.body = { ...req.body, destination: "folder" };
        destination = destinations.parse(
          await fields(req, labelOf(req.params.importID))
        );
      } catch (err) {
        return res.message(here, err);
      }
      // Done, or waiting on the conflicts page, which has its own choices
      const previous = await place.readState(req.importDirectory);
      if (previous && ["done", "waiting"].includes(previous.state))
        return res.redirect(req.baseUrl);
      if (!(await claim(req))) return res.message(req.baseUrl, new Error(BUSY));
      await place.clearCancel(req.importDirectory);
      // Trying a failed or interrupted run again, into the same folder, keeps
      // its choice to skip conflicts
      const mode =
        previous && previous.path === destination.path ? previous.mode : null;
      start(req, { destination, mode });
      res.message(req.baseUrl, "Adding files to " + destination.path);
    } catch (err) {
      next(err);
    }
  });

const SHOWN = 200;

// The lists of the conflicts and skipped pages
function lists(conflicts) {
  return {
    files: conflicts.files.slice(0, SHOWN),
    filesCount: conflicts.files.length,
    moreFiles: Math.max(0, conflicts.files.length - SHOWN),
    addresses: conflicts.addresses.slice(0, SHOWN),
    addressesCount: conflicts.addresses.length,
    moreAddresses: Math.max(0, conflicts.addresses.length - SHOWN),
  };
}

// "Ghost files already there": the source names the page when it is known
function titled(importID, rest) {
  const label = labelOf(importID);
  return label ? label + " files " + rest : "Files " + rest;
}

Folder.route("/conflicts/:importID")
  .get(async function (req, res, next) {
    try {
      const state = await place.readState(req.importDirectory);
      const conflicts = await place.readConflicts(req.importDirectory);
      if (!state || state.state !== "waiting" || !conflicts)
        return res.redirect(req.baseUrl);
      res.locals.pageTitle = titled(req.params.importID, "already there");
      res.locals.breadcrumbs.add(res.locals.pageTitle, "conflicts");
      res.locals.importID = req.params.importID;
      res.locals.placement = state;
      res.locals.conflicts = lists(conflicts);
      res.render("dashboard/import/conflicts");
    } catch (err) {
      next(err);
    }
  })
  .post(async function (req, res, next) {
    try {
      const state = await place.readState(req.importDirectory);
      if (!state || state.state !== "waiting") return res.redirect(req.baseUrl);

      if (req.body && req.body.choice === "skip") {
        if (!(await claim(req)))
          return res.message(req.baseUrl, new Error(BUSY));
        await place.clearCancel(req.importDirectory);
        start(req, { mode: "skip" });
        return res.message(req.baseUrl, "Adding the rest");
      }

      try {
        await place.decline(req.importDirectory);
      } catch (err) {
        if (!(err instanceof place.PlaceError)) throw err;
        return res.message(req.baseUrl, err);
      }
      res.message(req.baseUrl, "Nothing was added. The ZIP is ready.");
    } catch (err) {
      next(err);
    }
  });

// What a run that skipped conflicts left out
Folder.get("/skipped/:importID", async function (req, res, next) {
  try {
    const state = await place.readState(req.importDirectory);
    const skipped = await place.readSkipped(req.importDirectory);
    if (!state || state.state !== "done" || !skipped)
      return res.redirect(req.baseUrl);
    res.locals.pageTitle = titled(req.params.importID, "skipped");
    res.locals.breadcrumbs.add(res.locals.pageTitle, "skipped");
    res.locals.placement = state;
    res.locals.conflicts = lists(skipped);
    res.render("dashboard/import/skipped");
  } catch (err) {
    next(err);
  }
});

Folder.post("/cancel-folder/:importID", async function (req, res) {
  try {
    await place.cancel(req.importDirectory);
  } catch (err) {
    return res.message(req.baseUrl, new Error("Couldn't cancel"));
  }
  res.message(req.baseUrl, "Stopped adding files");
});

module.exports = Folder;
module.exports.LABELS = LABELS;
