const database = require("../database");
const decide = require("./direction");
const transfer = require("./transfer");

// Starts a site's first transfer: decides what to copy (direction.js) and,
// unless both sides have files, starts copying it in the background and
// resolves to "started". When both do it records choosing (the person is
// asked which to keep, at /transfer) and resolves to "ask", copying nothing.
// If deciding fails the site is left as a failed setup, for Try again.
async function begin(blogID) {
  let direction;

  try {
    direction = await decide(blogID);
  } catch (err) {
    console.error("GitHub: could not decide what to copy", blogID, err);
    await database.set(blogID, {
      preparing: Date.now(),
      error: "SETUP_FAILED",
    });
    return "started";
  }

  if (direction === "ask") {
    await database.set(blogID, { choosing: Date.now() });
    return "ask";
  }

  await database.set(blogID, { choosing: 0 });
  transfer.start(blogID, direction);
  return "started";
}

module.exports = begin;
