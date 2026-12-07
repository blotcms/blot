const { isAbsolute, relative, sep } = require("path");

// Whether path is strictly inside directory: not directory itself, not above
// it, and not a sibling whose name starts the same ("blog_1" and "blog_12").
// Both should be resolved (fs.realpath) first.
module.exports = function insideDirectory(directory, path) {
  const within = relative(directory, path);
  return !(
    !within ||
    within === ".." ||
    within.startsWith(".." + sep) ||
    isAbsolute(within)
  );
};
