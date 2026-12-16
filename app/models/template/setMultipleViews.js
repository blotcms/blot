const ensure = require("../../helper/ensure");
const setView = require("./setView");

module.exports = async function setMultipleViews(name, views) {
  ensure(name, "string").and(views, "object");

  let error;
  const saves = [];

  // The views are saved together. As before, the outcome is that of the
  // last save to finish, so an earlier failure can be masked by a later
  // success.
  for (const i in views) {
    saves.push(
      setView(name, views[i]).then(
        function () {
          error = undefined;
        },
        function (err) {
          error = err;
        }
      )
    );
  }

  await Promise.all(saves);

  if (error) throw error;
};
