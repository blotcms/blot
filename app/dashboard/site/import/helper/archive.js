// The archive reader the restore uses (export/restore/archive.js), for
// importers: an uploaded zip of any size, read in the sandbox and streamed
// from the bucket, never held in memory. Archive.open({ key } | { path })
// resolves to an archive with has(name), names(prefix), buffer(name, max),
// json(name, fallback) and each(names, fn(name, localPath)).
module.exports = require("../../../../export/restore/archive");
