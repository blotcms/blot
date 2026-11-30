const express = require("express");
const prettyPrice = require("helper/prettyPrice");
const Blog = require("models/blog");
const imports = require("export/imports");
const exportJob = require("export/job");
const restoreJob = require("export/restore/job");
const { isEmpty } = require("export/restore");

// Restoring a Blot export (app/export) into a site, #3034. The zip is
// uploaded a piece at a time from the page (see the view's script), into the
// bucket, so it never passes through one request or the app's disk. Then the
// export is read and summarised, and restored in the background into this
// site, if it is empty.

const Importer = express.Router();

const CLIENT_NAMES = {
  dropbox: "Dropbox",
  "google-drive": "Google Drive",
  icloud: "iCloud",
  git: "Git",
};

function base(req) {
  return req.baseUrl + "/blot";
}

// Errors from the upload's API go back as JSON for the page's script
function sendError(res, err) {
  res.status(err.status || 500).json({ error: err.message || "Error" });
}

// The finished exports of the person's other sites, which can be restored
// without downloading and uploading them
async function otherExports(req) {
  const result = [];

  for (const blogID of req.user.blogs || []) {
    if (blogID === req.blog.id) continue;

    const blog = await Blog.get({ id: blogID });

    if (!blog) continue;

    for (const record of await exportJob.list(blogID)) {
      if (record.state !== "done") continue;
      result.push({
        blogID,
        handle: blog.handle,
        title: blog.title,
        exportID: record.id,
        finished: new Date(record.finishedAt).toUTCString(),
      });
    }
  }

  return result;
}

// What "Create a new site from this export" sends to the create-site form,
// and the price of a site to show beside it, for a Stripe subscription
function newSite(user, summary) {
  const subscription = user.subscription || {};
  const site = {
    title: summary.title || "Untitled site",
    timeZone: summary.timeZone || "",
  };

  if (
    subscription.status === "active" &&
    subscription.plan &&
    typeof subscription.plan.amount === "number"
  ) {
    site.price = prettyPrice(subscription.plan.amount);
    site.interval = subscription.plan.interval;
  } else if (user.paypal && user.paypal.status === "ACTIVE") {
    site.paypal = true;
  }

  return site;
}

Importer.get("/blot", async function (req, res, next) {
  try {
    res.locals.breadcrumbs.add("Blot export", "blot");
    res.locals.restore = await restoreJob.get(req.blog.id);
    res.locals.otherExports = await otherExports(req);
    res.locals.partSize = imports.PART_SIZE;
    res.render("dashboard/import/blot");
  } catch (err) {
    next(err);
  }
});

// The upload's API: begin, add each piece, complete
Importer.post("/blot/uploads", async function (req, res) {
  try {
    res.json(
      await imports.begin(req.user.uid, {
        name: req.body.name,
        size: req.body.size,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
});

Importer.post("/blot/uploads/:uploadID/parts/:n", async function (req, res) {
  const piece =
    req.files && Array.isArray(req.files.piece) && req.files.piece[0];

  try {
    if (!piece) throw new imports.ImportError("No part was sent");
    await imports.part(
      req.user.uid,
      req.params.uploadID,
      req.params.n,
      piece.path
    );
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

Importer.post("/blot/uploads/:uploadID/complete", async function (req, res) {
  try {
    const record = await imports.complete(req.user.uid, req.params.uploadID);
    res.json({ url: base(req) + "/" + record.id });
  } catch (err) {
    sendError(res, err);
  }
});

// One of the person's own exports, read where it is
Importer.post("/blot/from-export", async function (req, res, next) {
  try {
    const blogID = req.body.blogID;

    if (!req.user.blogs.includes(blogID)) return next();

    const record = await exportJob.get(blogID, req.body.exportID);

    if (!record || record.state !== "done")
      return res.message(base(req), new Error("That export has expired"));

    const created = await imports.fromExport(req.user.uid, blogID, record);
    res.redirect(base(req) + "/" + created.id);
  } catch (err) {
    next(err);
  }
});

// The restore's progress and, once it is done, what it did
Importer.get("/blot/restore", async function (req, res, next) {
  try {
    const record = await restoreJob.get(req.blog.id);

    if (!record) return res.redirect(base(req));

    res.locals.breadcrumbs.add("Blot export", "blot");
    res.locals.breadcrumbs.add("Restore", "restore");
    res.locals.restore = Object.assign({}, record, {
      inProgress: restoreJob.inProgress(record),
      done: record.state === "done",
      failed: record.state === "failed",
      stepLabel: STEP_LABELS[record.step] || "Starting",
      clientName: record.report && CLIENT_NAMES[record.report.client],
      lostLabel:
        record.report && record.report.lost && record.report.lost.length
          ? record.report.lost.join(", ")
          : "",
    });
    res.render("dashboard/import/blot-restore");
  } catch (err) {
    next(err);
  }
});

Importer.get("/blot/restore/status", async function (req, res, next) {
  try {
    const record = await restoreJob.get(req.blog.id);
    res.set("Cache-Control", "no-store");
    res.json({
      state: record ? record.state : "none",
      step: record ? record.step : "",
      files: record ? record.files : 0,
    });
  } catch (err) {
    next(err);
  }
});

const STEP_LABELS = {
  settings: "Restoring settings",
  templates: "Restoring templates",
  assets: "Restoring images",
  hints: "Restoring post dates",
  folder: "Restoring files",
  links: "Restoring links and redirects",
  install: "Installing the template",
  done: "Finishing",
};

Importer.param("uploadID", async function (req, res, next, uploadID) {
  try {
    const record = await imports.get(req.user.uid, uploadID);

    if (!record) return next("route");

    req.import = record;
    next();
  } catch (err) {
    next(err);
  }
});

// What the export holds, and how it can be restored
Importer.get("/blot/:uploadID", async function (req, res, next) {
  try {
    if (req.import.state !== "ready") return res.redirect(base(req));

    let summary;

    try {
      summary = await imports.summarize(req.user.uid, req.import.id);
    } catch (err) {
      if (err.code !== "EARCHIVE") throw err;
      return res.message(base(req), err);
    }

    res.locals.breadcrumbs.add("Blot export", "blot");
    res.locals.breadcrumbs.add("Review", req.import.id);
    res.locals.importRecord = req.import;
    res.locals.summary = Object.assign({}, summary, {
      clientName: CLIENT_NAMES[summary.client],
      lostLabel: summary.lost.length ? summary.lost.join(", ") : "",
    });
    res.locals.empty = await isEmpty(req.blog);
    res.locals.newSite = newSite(req.user, summary);
    res.locals.restoring = restoreJob.inProgress(
      await restoreJob.get(req.blog.id)
    );
    res.render("dashboard/import/blot-review");
  } catch (err) {
    next(err);
  }
});

// Restores into this site, which must be empty
Importer.post("/blot/:uploadID/restore", async function (req, res, next) {
  try {
    if (req.import.state !== "ready") return res.redirect(base(req));

    const current = await restoreJob.get(req.blog.id);

    if (!restoreJob.inProgress(current) && !(await isEmpty(req.blog)))
      return res.message(
        base(req) + "/" + req.import.id,
        new Error(
          "This site already has files, so the export can't be restored into it"
        )
      );

    await restoreJob.start(req.blog.id, {
      importID: req.import.id,
      objectKey: req.import.key,
      uid: req.user.uid,
    });

    res.redirect(base(req) + "/restore");
  } catch (err) {
    next(err);
  }
});

module.exports = Importer;
module.exports.CLIENT_NAMES = CLIENT_NAMES;
