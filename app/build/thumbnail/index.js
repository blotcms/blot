const Candidates = require("./candidates");
const Create = require("./create");
const Transformer = require("helper/transformer");
const STORE_PREFIX = "thumbnails";
const debug = require("debug")("blot:entry:build:thumbnail");
const { report } = require("build/flags");

async function thumbnail(blog, path, metadata, html) {
  let store, candidates;

  // Attempt to build a list of candidate image
  // src and paths based on the content of the
  // html generated from the blog post and the
  // metadata extracted from the blog post.
  candidates = Candidates(metadata, html);

  debug(blog.id, path, candidates);

  store = new Transformer(blog.id, STORE_PREFIX);

  // An image that can't be a thumbnail (too small, unsupported format) is
  // stored as a result like any other, keyed by the file's content, so the
  // next build of the post skips its sandbox job. Only an image the job read
  // and refused is stored (err.invalid); a failure to read it or to run the
  // job is not, so it is tried again.
  async function createOrReject(path) {
    try {
      return await Create(blog.id, path);
    } catch (err) {
      if (err && err.invalid) return { rejected: err.message };
      throw err;
    }
  }

  // A cached result's files are linked without asking the bucket whether
  // they are still there: every routine removal deletes the cache entry
  // first, and the weekly sweep deletes any left pointing at missing files
  // and rebuilds the entries that link them (storage/sweep/generated.js)

  // The first candidate which produces thumbnails wins
  let thumbnails = null;
  let problem = null;

  function failed(candidate, err, rejected) {
    if (!problem) problem = { candidate, err, rejected };
  }

  for (const candidate of candidates) {
    const found = await lookup(store, candidate, createOrReject, failed);

    // We don't care if a candidate produces an error
    // we just keep going on down the list...
    if (found) {
      thumbnails = found;
      break;
    }
  }

  debug(blog.id, "final thumbnails", thumbnails);

  // The post has images but none made a thumbnail: say why, for the first
  if (!thumbnails && problem) {
    report(
      problem.err && problem.err.timedOut
        ? { code: "THUMBNAIL_TIMEOUT", target: problem.candidate }
        : {
            code: "THUMBNAIL_FAILED",
            target: problem.candidate,
            error: problem.rejected || (problem.err && problem.err.message),
          }
    );
  }

  return thumbnails;
}

// Looks up the thumbnails for one candidate. Resolves to undefined if there
// aren't any, whether the candidate was rejected or failed.
async function lookup(store, candidate, create, failed) {
  let thumbnails;

  try {
    thumbnails = await store.lookup(candidate, create);
  } catch (err) {
    debug(candidate, err);
    failed(candidate, err);
    return undefined;
  }

  if (thumbnails && thumbnails.rejected !== undefined) {
    debug(candidate, "rejected:", thumbnails.rejected);
    failed(candidate, null, thumbnails.rejected);
    return undefined;
  }

  debug(candidate, null, thumbnails);

  return thumbnails;
}

module.exports = thumbnail;
