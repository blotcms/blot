// The few git commands the specs run in a clone, with the names they were
// written with. Each one is just the git command line of the same name, run
// with the client's own git wrapper (../../git.js), and returns a promise of
// git's output. Any other command goes through raw(args).
const Git = require("clients/git/git");

module.exports = function (directory) {
  const git = Git(directory);

  // command is the start of the git command line; args are the arguments the
  // spec passed
  function run(command, args) {
    return git.raw(command.concat([].slice.call(args)));
  }

  const commands = {
    // Specs were written to call this, so it stays; there is nothing to silence
    silent: function () {
      return commands;
    },
    raw: function (args) {
      return git.raw(args);
    },
    init: function () {
      return run(["init"], arguments);
    },
    addRemote: function () {
      return run(["remote", "add"], arguments);
    },
    clone: function () {
      return run(["clone"], arguments);
    },
    add: function () {
      return run(["add"], arguments);
    },
    commit: function () {
      return run(["commit", "-m"], arguments);
    },
    push: function () {
      return run(["push"], arguments);
    },
    pull: function () {
      return run(["pull"], arguments);
    },
    addTag: function () {
      return run(["tag"], arguments);
    },
    checkoutLocalBranch: function () {
      return run(["checkout", "-b"], arguments);
    },
    remote: function (args) {
      return git.raw(["remote"].concat(args));
    },
    revparse: async function (args) {
      return (await git.raw(["rev-parse"].concat(args))).trim();
    },
  };

  return commands;
};
