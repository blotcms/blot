const fs = require("fs-extra");
const moment = require("moment");
const prettySize = require("../../../helper/prettySize");
const tempDir = require("../../../helper/tempDir")();
const { join } = require("path");
const { LABELS } = require("./folder");

// An import's ID starts with its importer's label ("Day One-<time>"), so the
// row's logo is found from the label: the importer's identifier names the
// file, except where its page uses another one. A label no importer has any
// more (LinkedIn, DEV, Hashnode) gets no logo rather than a broken image.
const LOGO_FILES = { arena: "are.na", "tumblr-export": "tumblr" };
const LOGOS = new Map();
for (const [slug, label] of Object.entries(LABELS)) {
  const logo = "/images/configure/" + (LOGO_FILES[slug] || slug) + ".svg";
  LOGOS.set(label.toLowerCase(), logo);
  LOGOS.set(slug, logo);
}

// What place.js wrote about adding the import's files to the folder, for
// the row: one flag per state, and stopped for a run whose lease lapsed (a
// deploy), which can be run again
function placementOf(directory, leased) {
  let state;
  try {
    state = fs.readJsonSync(join(directory, "placement.json"));
  } catch (e) {
    return null;
  }
  if (!state || !state.path) return null;
  const running = state.state === "running" && leased;
  return {
    path: state.path,
    added: state.added || 0,
    skipped: state.skipped || 0,
    // Runs from before skipped.json have a count and nothing to list
    skippedListed: fs.existsSync(join(directory, "skipped.json")),
    conflicts: state.conflicts || { files: 0, addresses: 0 },
    error: state.error,
    running,
    stopped: state.state === "running" && !leased,
    waiting: state.state === "waiting",
    done: state.state === "done",
    failed: state.state === "failed",
    cancelled: state.state === "cancelled",
    declined: state.state === "declined",
  };
}

// Lists all the imports for a given blog
module.exports = async function (req, res, next) {
  try {
    const imports = await fs.readdir(join(tempDir, "import", req.blog.id));

    res.locals.imports = imports
      .filter(
        (i) =>
          !fs.existsSync(join(tempDir, "import", req.blog.id, i, "deleted.txt"))
      )
      .map((i) => {
        let size;
        let started;
        let importedOn;
        let identifier;
        let name;
        let lastStatus;
        let error;
        let cancelled;
        let timestamp;

        try {
          size = prettySize(
            Math.round(
              fs.statSync(join(tempDir, "import", req.blog.id, i, "result.zip"))
                .size / 1000
            ),
            0
          ); // no decimals
        } catch (e) {}

        try {
          const lastDash = i.lastIndexOf("-");
          name = i.slice(0, lastDash);
          timestamp = parseInt(i.slice(lastDash + 1), 10);
          started = moment(timestamp).fromNow();
          importedOn = moment(timestamp).format("MMM D, YYYY");
        } catch (e) {}

        try {
          cancelled = fs.readFileSync(
            join(tempDir, "import", req.blog.id, i, "cancelled.txt"),
            "utf-8"
          );
        } catch (e) {}

        try {
          identifier = fs.readFileSync(
            join(tempDir, "import", req.blog.id, i, "identifier.txt"),
            "utf-8"
          );
        } catch (e) {}

        try {
          error = fs.readFileSync(
            join(tempDir, "import", req.blog.id, i, "error.txt"),
            "utf-8"
          );
        } catch (e) {}

        try {
          lastStatus = fs.readFileSync(
            join(tempDir, "import", req.blog.id, i, "status.txt"),
            "utf-8"
          );
        } catch (e) {}

        const leaseExpiry = require("./lifecycle").leaseExpiry(
          join(tempDir, "import", req.blog.id, i)
        );
        const leased = leaseExpiry !== undefined && leaseExpiry > Date.now();
        const placement = placementOf(
          join(tempDir, "import", req.blog.id, i),
          leased
        );

        if (placement && placement.running) {
          // The import is done and its files are going into the folder
          lastStatus = lastStatus || "Adding to " + placement.path;
        } else if (leaseExpiry !== undefined && !leased && !placement) {
          error = "Import worker stopped. Delete this import and try again.";
        }

        return {
          id: i,
          name,
          icon: name ? LOGOS.get(name.toLowerCase()) : undefined,
          identifier,
          cancelled,
          size,
          error,
          lastStatus: cancelled
            ? lastStatus === "Cancelled"
              ? "Cancelled"
              : "Cancelling"
            : error
              ? error
              : lastStatus,
          started,
          importedOn,
          timestamp,
          complete:
            !(placement && placement.running) &&
            (!!size || !!error || lastStatus === "Cancelled"),
          placement,
          // What the row's Cancel stops: the adding, or the import itself
          cancelAction:
            placement && placement.running ? "cancel-folder" : "cancel",
          // A run that failed or was cut short is tried again in one click,
          // into the folder it was going to
          retryFolder:
            placement && (placement.failed || placement.stopped)
              ? placement.path
              : null,
          // Add to my folder: beside the download, until the files are in
          canAddToFolder:
            !!size &&
            !cancelled &&
            !error &&
            (!placement ||
              placement.stopped ||
              placement.failed ||
              placement.cancelled ||
              placement.declined),
        };
      })
      .filter((i) => !!i && !!i.name);

    // sort by timestamp
    res.locals.imports.sort((a, b) => {
      return b.timestamp - a.timestamp;
    });
  } catch (e) {
    //
  }
  next();
};
