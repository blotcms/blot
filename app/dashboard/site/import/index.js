const express = require("express");
const Import = express.Router();
const { join } = require("path");
const tempDir = require("helper/tempDir")();
const fs = require("fs-extra");
const list = require("./list");
const request = require("./request");
const insideDirectory = require("./helper/inside_directory");
const sse = require("helper/sse")({
  channel: (req) => `import:status:${req.blog.id}`,
});

Import.use((req, res, next) => {
  res.locals.importBase = res.locals.base + "/import";
  res.locals.breadcrumbs.add("Import", "import");
  next();
});

// Shared with ./folder.js, whose router needs it too
async function importDirectoryParam(req, res, next) {
  try {
    const blogImportDirectory = await fs.realpath(
      join(tempDir, "import", req.blog.id)
    );

    const userSuppliedImportDirectory = await fs.realpath(
      join(tempDir, "import", req.blog.id, req.params.importID)
    );

    // One of this blog's imports: a directory inside its own, and not the
    // blog's directory itself or another blog's whose ID starts the same
    if (!insideDirectory(blogImportDirectory, userSuppliedImportDirectory)) {
      return next(new Error("Invalid import"));
    }

    req.importDirectory = userSuppliedImportDirectory;
    next();
  } catch (err) {
    next(err);
  }
}

Import.param("importID", importDirectoryParam);

Import.get("/", list, request.pending, (req, res) => {
  res.render("dashboard/import");
});

Import.get("/status", sse);

Import.use(request);

Import.get("/download/:importID", async function (req, res, next) {
  try {
    const resultZip = join(req.importDirectory, "result.zip");

    let identifier = req.params.importID;

    try {
      identifier = await fs.readFile(
        join(req.importDirectory, "identifier.txt"),
        "utf-8"
      );
    } catch (e) {}

    if (fs.existsSync(join(req.importDirectory, "cancelled.txt"))) {
      return next(new Error("Import was cancelled"));
    }

    if (!fs.existsSync(resultZip)) {
      return next(new Error("Result zip does not exist"));
    }

    // Adds a name for the output file
    res.attachment(identifier + ".zip");
    fs.createReadStream(resultZip).pipe(res);
  } catch (e) {
    return next(new Error("Failed to download import"));
  }
});

Import.post("/cancel/:importID", async function (req, res) {
  try {
    // A list rendered before the ZIP was made still posts here once the
    // files are being added to the folder: stop that instead, since
    // cancelling the finished import would only refuse its ZIP
    if (await fs.pathExists(join(req.importDirectory, "result.zip")))
      await require("./place").cancel(req.importDirectory);
    else await require("./lifecycle").cancel(req.importDirectory);
  } catch (e) {
    return res.message(req.baseUrl, new Error("Failed to cancel import"));
  }

  res.message(req.baseUrl, "Cancelled import");
});

Import.post("/delete/:importID", async function (req, res) {
  try {
    if (!(await require("./lifecycle").remove(req.importDirectory))) {
      return res.message(
        req.baseUrl,
        "Cancellation requested; remove the import after it stops"
      );
    }
  } catch (e) {
    return res.message(req.baseUrl, new Error("Failed to remove import"));
  }

  res.message(req.baseUrl, "Removed import");
});

// Before the importers: it reads their forms' choice of where the files go
const Folder = require("./folder");
Folder.param("importID", importDirectoryParam);
Import.use(Folder);
Import.use(require("./blot"));
Import.use(require("./sources/arena/router"));
Import.use(require("./sources/wordpress/router"));
Import.use(require("./sources/squarespace/router"));
Import.use(require("./sources/blogger/router"));
Import.use(require("./sources/substack/router"));
Import.use(require("./sources/dev-to/router"));
Import.use(require("./sources/hashnode/router"));
Import.use(require("./sources/ghost/router"));
Import.use(require("./sources/flickr/router"));
Import.use(require("./sources/instagram/router"));
Import.use(require("./sources/threads/router"));
Import.use(require("./sources/linkedin/router"));
Import.use(require("./sources/medium/router"));
Import.use(require("./sources/movable-type/router"));
Import.use(require("./sources/x/router"));
Import.use(require("./sources/letterboxd/router"));
Import.use(require("./sources/day-one/router"));
Import.use(require("./sources/write-as/router"));
Import.use(require("./sources/bear-blog/router"));
Import.use(require("./sources/buttondown/router"));
Import.use(require("./sources/tumblr/router"));
Import.use(require("./sources/tumblr-export/router"));
Import.use(require("./sources/goodreads/router"));
Import.use(require("./sources/feed/router"));

module.exports = Import;
