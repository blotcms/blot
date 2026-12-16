const progress = require("../../../../sync/progress");

// More than any blog's folder holds: a larger figure is a bad header
const MAX_PENDING = 1000 * 1000;

// The macserver sends each change as its own request, with x-blot-pending:
// how many of the blog's changes it has still to send, counting this one.
// Once this request's paths are queued, the transfer's total is the count so
// far plus the others, so a big copy shows "x of y" from its first file and
// ends with its last (sync/progress.js). Called before the route answers, so
// the next request (sent once this one is answered) can't be overtaken. A
// macserver without the header, or a bad value, leaves the bar counting as
// before. Never rejects.
module.exports = async function reportPending(req, blogID) {
  const header = req.header("x-blot-pending");
  if (typeof header !== "string" || !/^\d+$/.test(header.trim())) return;

  const pending = Number(header.trim());
  if (pending < 1 || pending > MAX_PENDING) return;

  await progress.expectRemaining(blogID, pending - 1);
};
