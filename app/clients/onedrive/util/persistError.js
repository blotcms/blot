const { classify } = require("./classifyError");

// A sync a disconnect stopped (its signal's error, or a request it cut off)
const cancelled = (err) =>
  !!err && (err.code === "ECANCELED" || err.name === "AbortError");

// Store an error on the site's account row when the person must act on it.
// Transient failures are ignored so a durable error (401) isn't overwritten by
// a later 500, and a healthy account isn't marked broken by a blip.
async function persistError(blogID, err, source) {
  // A sync a disconnect stopped: the account is about to go
  if (cancelled(err)) return;

  const classified = classify(err, source);

  if (!classified.persist) return;

  // Required here, not at the top: ../database requires models/blog, which
  // can load this module before ../database has assigned its exports.
  return require("../database").setError(blogID, classified);
}

module.exports = persistError;
