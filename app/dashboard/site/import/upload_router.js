const express = require("express");
const fs = require("fs-extra");
const { extname, join } = require("path");

const init = require("./init");
const normalizeIdentifier = require("./helper/normalize_identifier");

// The route for an importer that reads an uploaded export file:
//
//   uploadRouter({
//     slug: "ghost",                 // /import/ghost, views/dashboard/import/ghost.html
//     label: "Ghost",                // the import's name and its icon's
//     extensions: [".json"],         // what the upload must end with
//     options: (body) => ({}),       // the form's other fields, checked; throws
//     run: (path, job, options) => promise, // writes into job.outputDirectory
//   })
//
// The response goes back as soon as the job has started; the job's progress
// reaches the import list through its status.
module.exports = function uploadRouter({
  slug,
  label,
  extensions,
  options = () => ({}),
  run,
}) {
  const Importer = express.Router();
  const here = (req) => req.baseUrl + "/" + slug;
  const fail = (req, res, upload, error) => {
    if (upload && upload.path) fs.remove(upload.path).catch(() => {});
    res.message(here(req), error);
  };

  Importer.route("/" + slug)
    .get(function (req, res) {
      res.locals.breadcrumbs.add(label, slug);
      res.render("dashboard/import/" + slug);
    })
    .post(function (req, res) {
      const upload =
        req.files &&
        Array.isArray(req.files.exportUpload) &&
        req.files.exportUpload[0];

      if (!upload || !upload.path)
        return fail(
          req,
          res,
          upload,
          new Error(`Please select a ${label} export file.`)
        );

      const extension = extname(upload.originalFilename || "").toLowerCase();
      if (!extensions.includes(extension))
        return fail(
          req,
          res,
          upload,
          new Error(
            `Please upload the ${extensions.join(" or ")} file ${label} exported.`
          )
        );

      let parsed;
      try {
        parsed = options(req.body || {});
      } catch (error) {
        return fail(req, res, upload, error);
      }

      const job = init({
        blogID: req.blog.id,
        label,
        destination: req.importDestination,
      });
      const releaseUpload = req.retainUpload
        ? req.retainUpload(upload)
        : () => fs.remove(upload.path);
      res.message(req.baseUrl, "Began import");

      (async () => {
        try {
          await job.run(async () => {
            await fs.outputFile(
              join(job.importDirectory, "identifier.txt"),
              normalizeIdentifier(upload.originalFilename, {
                extensions,
                fallback: `${label} export`,
              }),
              "utf8"
            );
            await run(upload.path, job, parsed);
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

  return Importer;
};
