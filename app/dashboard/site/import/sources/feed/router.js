const express = require("express");
const fs = require("fs-extra");
const { extname, join } = require("path");

const init = require("dashboard/site/import/init");
const normalizeIdentifier = require("dashboard/site/import/helper/normalize_identifier");
const feed = require("./index");

const EXTENSIONS = [".xml", ".rss", ".atom", ".json", ".bar", ".zip"];

// A feed is imported from its address, or from a feed file someone uploads
// (Micro.blog's JSON Feed export, a feed saved from a site that is gone)
const Importer = express.Router();

Importer.route("/feed")
  .get(function (req, res) {
    res.locals.breadcrumbs.add("RSS feed", "feed");
    res.render("dashboard/import/feed");
  })
  .post(function (req, res) {
    const here = req.baseUrl + "/feed";
    const upload =
      req.files &&
      Array.isArray(req.files.exportUpload) &&
      req.files.exportUpload[0];
    const hasFile = !!(upload && upload.path && upload.size);
    const discard = () => {
      if (upload && upload.path) fs.remove(upload.path).catch(() => {});
    };

    let feedURL;
    try {
      feedURL = hasFile ? "" : feed.parseFeedURL(req.body && req.body.feedURL);
    } catch (error) {
      discard();
      return res.message(here, error);
    }

    if (!hasFile && !feedURL) {
      discard();
      return res.message(
        here,
        new Error("Enter the address of a feed, or upload a feed file.")
      );
    }

    if (
      hasFile &&
      !EXTENSIONS.includes(extname(upload.originalFilename || "").toLowerCase())
    ) {
      discard();
      return res.message(
        here,
        new Error(
          "Please upload a feed file (.xml, .rss, .atom or .json) or a Micro.blog archive (.bar)."
        )
      );
    }

    // An empty file input still sends a part; it isn't kept
    if (!hasFile) discard();

    const job = init({
      blogID: req.blog.id,
      label: "Feed",
      destination: req.importDestination,
    });
    const releaseUpload = !hasFile
      ? async () => {}
      : req.retainUpload
        ? req.retainUpload(upload)
        : () => fs.remove(upload.path);
    res.message(req.baseUrl, "Began import");

    const identifier = hasFile
      ? normalizeIdentifier(upload.originalFilename, {
          extensions: EXTENSIONS,
          fallback: "Feed",
        })
      : normalizeIdentifier(new URL(feedURL).hostname, { fallback: "Feed" });

    (async () => {
      try {
        await job.run(async () => {
          await fs.outputFile(
            join(job.importDirectory, "identifier.txt"),
            identifier,
            "utf8"
          );
          await feed(job.outputDirectory, job.status, {
            feedURL,
            file: hasFile ? upload.path : undefined,
            archive:
              hasFile &&
              [".bar", ".zip"].includes(
                extname(upload.originalFilename || "").toLowerCase()
              ),
          });
        });
      } catch (error) {
        console.error("Failed to clean up import", error);
      }

      try {
        await releaseUpload();
      } catch (error) {
        console.error("Failed to remove import upload", error);
      }
    })();
  });

module.exports = Importer;
