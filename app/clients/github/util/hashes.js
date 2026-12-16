// Maps the SHA-1 of a file's bytes in the blog folder (storage/folder's stat
// with { sha1: true }) to its git blob SHA on GitHub, so a sync can tell an
// unchanged file without downloading or reading it (clients/util/remoteHashes)
module.exports = require("clients/util/remoteHashes")("github");
