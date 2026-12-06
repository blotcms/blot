const express = require("express");
const fs = require("fs-extra");
const { join } = require("path");

const init = require("dashboard/site/import/init");
const normalizeIdentifier = require("dashboard/site/import/helper/normalize_identifier");
const tumblr = require("./index");

const Importer = express.Router();

Importer.route("/tumblr")
  .get(function (req, res) {
    res.locals.breadcrumbs.add("Tumblr", "tumblr");
    res.render("dashboard/import/tumblr");
  })
  .post(function (req, res) {
    let host;
    try {
      host = tumblr.parse.parseBlog(req.body && req.body.blog);
    } catch (error) {
      return res.message(req.baseUrl + "/tumblr", error);
    }

    const reblogs = !!(req.body && req.body.reblogs);
    const job = init({
      blogID: req.blog.id,
      label: "Tumblr",
      destination: req.importDestination,
    });
    res.message(req.baseUrl, "Began import");

    (async () => {
      try {
        await job.run(async () => {
          await fs.outputFile(
            join(job.importDirectory, "identifier.txt"),
            normalizeIdentifier(host, { fallback: "Tumblr blog" }),
            "utf8"
          );
          await tumblr(job.outputDirectory, job.status, { host, reblogs });
        });
      } catch (error) {
        console.error("Failed to clean up Tumblr import", error);
      }
    })();
  });

module.exports = Importer;
