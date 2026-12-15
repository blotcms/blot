// Where a OneDrive setup has got to, for the dashboard's checklist
// (views/authenticate.html and views/index.html). The steps are:
//   signIn: sign in to Microsoft, until Blot has the account
//   folder: Blot creates the site's folder in OneDrive
//   copy:   Blot copies the site's files into it
//
// pending is the setup that routes/dashboard.js's /authenticate put in this
// browser's session (req.session.onedrive). routes/setup.js adds to it as it
// goes and saves the session after each step: the email once the account is
// loaded, then the folder's name. It removes it once the setup ends, whether
// the copy finished or not.
//
// Before Microsoft sends the person back there is no pending setup: the
// person signs in, and Blot's steps wait.
module.exports = function setupState(pending, options = {}) {
  const running = !!pending;

  let stage;
  if (!running) stage = "start";
  else if (!pending.email) stage = "signIn";
  else if (typeof pending.folder !== "string") stage = "folder";
  else stage = "copy";

  const order = ["signIn", "folder", "copy"];
  const at = order.indexOf(stage);

  // The class each of Blot's steps takes: done, active (with a spinner) or
  // todo. Before Microsoft sends the person back, signing in is theirs to
  // do, so it has no class
  const step = (name) => {
    const index = order.indexOf(name);
    const className = !running
      ? name === "signIn"
        ? ""
        : "todo"
      : index < at
        ? "done"
        : index === at
          ? "active"
          : "todo";

    return {
      className,
      done: className === "done",
      active: className === "active",
      todo: className === "todo",
      // Always set, so the view doesn't find another problem further up
      problem: "",
    };
  };

  const signIn = step("signIn");

  // A cancelled or failed sign-in comes back to the setup page with an error
  if (!running && options.error) {
    signIn.className = "problem";
    signIn.problem = options.error;
  }

  return {
    running,
    stage,
    email: (running && pending.email) || "",
    steps: {
      signIn,
      folder: step("folder"),
      copy: step("copy"),
    },
  };
};

// How long after /authenticate starts a setup it may still be waiting to take
// the folder lock
const START_GRACE_MS = 60 * 1000;

// Whether the setup in this session has stopped without clearing it: a deploy
// or crash killed the process running it, so routes/setup.js never removed
// it. A running setup holds the blog's folder lock throughout (setup runs
// inside sync()). held is whether that lock is held now.
module.exports.stopped = function stopped(pending, held, now = Date.now()) {
  if (!pending || held) return false;
  if (typeof pending.started !== "number") return true;
  return now - pending.started > START_GRACE_MS;
};

module.exports.START_GRACE_MS = START_GRACE_MS;
