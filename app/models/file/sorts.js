const key = require("./key");

// The orders a directory's children are indexed in, beside the names set.
// Each is a sorted set per directory (key.sort), all at score 0, so a page
// in that order is a range of it. The writers in index.js, rebuild and the
// backfill (checkSorts) all read this list, so a new order is a new entry
// here and a run of scripts/storage/add-file-index-sorts.js --order <name>.
//
// - name: the order's part of the key, and what the backfill's --order takes
// - holds(entry): whether a child ({ name, type }) belongs in the set
// - member(name): how the child is spelled in it
// - sentinel (optional): a member every built set holds, so the set exists
//   even when no child belongs in it. Redis deletes an empty sorted set, so
//   without one a directory with no subfolders would look the same as one
//   whose set was never built. It sorts after every child (members start
//   with \x01 or \x02), so it never shows in a range of children.
const SENTINEL = "\u0003";

module.exports = [
  {
    // Every child, in natural name order (key.sortMember)
    name: "all",
    holds: function () {
      return true;
    },
    member: key.sortMember,
  },
  {
    // Only the subfolders, in the same order, so a listing can put folders
    // first (or last, or leave them out) and still page by position: see
    // range's folders option
    name: "dirs",
    holds: function (entry) {
      return entry.type === "dir";
    },
    member: key.sortMember,
    sentinel: SENTINEL,
  },
];
