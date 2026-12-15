const clfdate = require("helper/clfdate");

// A push to one of the repositories the App is installed on. Step 3 of
// #3354 syncs the sites whose folders it touches.
module.exports = async function push(payload, { delivery }) {
  const repository = payload.repository || {};
  console.log(
    clfdate(),
    "GitHub: push",
    "repo",
    repository.id,
    "ref",
    payload.ref,
    "after",
    payload.after,
    "delivery",
    delivery
  );
};
