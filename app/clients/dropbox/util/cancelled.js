// Whether err is how a sync stops once its folder lock's signal has aborted
// (sync/seize.js, for a disconnect): the signal's own error (code
// ECANCELED, which is also what the built-in fetch rejects with for a
// request the signal cuts off), a request cut off by a signal aborted without
// a reason (the built-in fetch's DOMException AbortError), or a reset's
// AbortError between steps. With signal, also whenever it has
// aborted, whatever the error. Nothing is persisted or retried for these.
module.exports = function cancelled(err, signal) {
  if (signal && signal.aborted) return true;
  return !!err && (err.code === "ECANCELED" || err.name === "AbortError");
};
