const express = require("express");
const imports = require("../../../../export/imports");

// The API a page's script (app/views/js/chunked-upload.js) uploads a zip
// through: begin, add each piece, complete. Mounted under the page's path by
// the restore (blot.js) and by an importer that takes large uploads
// (upload_router.js). The uploads belong to the signed-in account
// (export/imports.js), so they are checked against req.user, whatever the
// site.
//
//   POST uploads                  { name, size } -> { id, partSize, parts }
//   POST uploads/:id/parts/:n     piece (a file) -> { ok: true }
//   POST uploads/:id/complete     -> { id, url }
//
// maxSize is the most one file may be. url(req, record), if given, is where
// the page goes once the upload is complete.

// Errors go back as JSON for the page's script
function sendError(res, err) {
  res.status(err.status || 500).json({ error: err.message || "Error" });
}

module.exports = function uploadsRouter({ maxSize, url } = {}) {
  const Uploads = express.Router();

  Uploads.post("/uploads", async function (req, res) {
    try {
      res.json(
        await imports.begin(
          req.user.uid,
          { name: req.body.name, size: req.body.size },
          { maxSize }
        )
      );
    } catch (err) {
      sendError(res, err);
    }
  });

  Uploads.post("/uploads/:uploadID/parts/:n", async function (req, res) {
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

  Uploads.post("/uploads/:uploadID/complete", async function (req, res) {
    try {
      const record = await imports.complete(req.user.uid, req.params.uploadID);
      res.json({ id: record.id, url: url ? url(req, record) : undefined });
    } catch (err) {
      sendError(res, err);
    }
  });

  return Uploads;
};
