const client = require("models/client");
const keys = require("./key");
const dependentsKey = keys.dependents;
const _ = require("lodash");

// The purpose of this function is to store the
// fact that a given blog post is dependent on
// the contents of another file in the blog's folder.
// For each dependency's path, we add this entry's path
// to the set containing the dependency's dependents!
// This means when the dependency changes (even if it is
// not an entry) we can rebuild this entry.
//
// Keys are lowercased (see key.js), so two dependencies which differ only by
// case share one set.

module.exports = async function (blogID, entry, previous_dependencies) {
  let removed_dependencies;
  let current_dependencies = [];
  const multi = client.multi();

  // Since this post is no longer available, none of its current or former
  // dependencies are still dependencies. Remove everything.
  if (entry.deleted) {
    removed_dependencies = _.union(entry.dependencies, previous_dependencies);

    // Since this post exists, we need to work out which dependencies were
    // added since the last time this post was saved. We also need to work
    // out which dependencies were removed.
  } else {
    current_dependencies = entry.dependencies;
    removed_dependencies = _.difference(
      previous_dependencies,
      entry.dependencies
    );
  }

  // Dependencies which differ only by case share a key, so a removed one
  // must not take the entry out of a set a remaining one still needs.
  const wantedKeys = new Set(
    current_dependencies.map(function (path) {
      return dependentsKey(blogID, path);
    })
  );

  removed_dependencies.forEach(function (path) {
    const key = dependentsKey(blogID, path);
    if (!wantedKeys.has(key)) multi.sRem(key, entry.path);
  });

  wantedKeys.forEach(function (key) {
    multi.sAdd(key, entry.path);
  });

  await multi.exec();
};
