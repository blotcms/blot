const express = require("express");
const fs = require("fs-extra");
const { extname, join } = require("path");

const imports = require("../../../export/imports");
const init = require("./init");
const { Archive } = require("./helper/archive");
const normalizeIdentifier = require("./helper/normalize_identifier");
const uploadsRouter = require("./helper/uploads_router");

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
// An importer whose exports can be far bigger than the dashboard parses in
// one request (30 MB) opts in with large: true. It takes one or more zips of
// up to imports.IMPORTER_MAX_SIZE each, at most imports.IMPORTER_MAX_FILES of
// them. The page uploads each in pieces into the bucket
// (js/chunked-upload.js, through the routes at /<slug>/uploads) and then
// posts the form with each upload's ID as uploadID. The zips are read where
// they are, never copied to disk, and run is given an opened Archive for each
// (helper/archive.js), in the order they were chosen:
//
//     run: (archives, job, options) => promise
//
// Each upload is deleted once the import has finished or failed.
//
// The response goes back as soon as the job has started; the job's progress
// reaches the import list through its status.
module.exports = function uploadRouter({
  slug,
  label,
  extensions,
  options = () => ({}),
  large = false,
  run,
}) {
  const Importer = express.Router();
  const here = (req) => req.baseUrl + "/" + slug;
  const fail = (req, res, upload, error) => {
    if (upload && upload.path) fs.remove(upload.path).catch(() => {});
    res.message(here(req), error);
  };

  if (large)
    Importer.use(
      "/" + slug,
      uploadsRouter({ maxSize: imports.IMPORTER_MAX_SIZE })
    );

  // The uploads the form posted, which must be the account's own, finished,
  // and of the kind of file this importer reads
  async function chosenUploads(req) {
    const given = [].concat((req.body && req.body.uploadID) || []);

    if (!given.length) throw new Error(`Please select a ${label} export file.`);

    if (given.length > imports.IMPORTER_MAX_FILES)
      throw new Error(
        `Please upload at most ${imports.IMPORTER_MAX_FILES} files at a time.`
      );

    const records = [];

    for (const id of new Set(given)) {
      const record = await imports.get(req.user.uid, id);

      if (!record || record.from !== "upload" || record.state !== "ready")
        throw new Error(
          "An upload has expired. Please upload the files again."
        );

      // An upload begun for the restore may be bigger than an importer takes
      if (Number(record.size) > imports.IMPORTER_MAX_SIZE)
        throw new Error(
          `Please upload files of at most ${imports.IMPORTER_MAX_SIZE / 1024 ** 3} GB.`
        );

      if (!extensions.includes(extname(record.name).toLowerCase()))
        throw new Error(
          `Please upload the ${extensions.join(" or ")} file ${label} exported.`
        );

      records.push(record);
    }

    return records;
  }

  async function startLarge(req, res) {
    let records, parsed;

    try {
      records = await chosenUploads(req);
      parsed = options(req.body || {});
    } catch (error) {
      return res.message(here(req), error);
    }

    const uid = req.user.uid;
    const job = init({
      blogID: req.blog.id,
      label,
      destination: req.importDestination,
    });
    const archives = [];

    res.message(req.baseUrl, "Began import");

    try {
      await job.run(async () => {
        await fs.outputFile(
          join(job.importDirectory, "identifier.txt"),
          normalizeIdentifier(records[0].name, {
            extensions,
            fallback: `${label} export`,
          }),
          "utf8"
        );
        for (const record of records)
          archives.push(await Archive.open({ key: record.key }));
        await run(archives, job, parsed);
      });
    } catch (error) {
      console.error("Failed to clean up import", error);
    }

    // The exports are the person's, kept in the bucket only for the import
    for (const archive of archives) archive.close();
    for (const record of records) {
      try {
        await imports.remove(uid, record.id);
      } catch (error) {
        console.error("Failed to remove import upload", error);
      }
    }
  }

  Importer.route("/" + slug)
    .get(function (req, res) {
      res.locals.breadcrumbs.add(label, slug);
      if (large) {
        res.locals.partSize = imports.PART_SIZE;
        res.locals.uploadURL = here(req) + "/uploads";
        res.locals.maxFiles = imports.IMPORTER_MAX_FILES;
        res.locals.maxSize = imports.IMPORTER_MAX_SIZE;
      }
      res.render("dashboard/import/" + slug);
    })
    .post(function (req, res, next) {
      if (large) {
        startLarge(req, res).catch(next);
        return;
      }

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
