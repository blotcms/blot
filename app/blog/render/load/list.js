const Entry = require("../../../models/entry/instance");

// A template's own list can have items with a property of the same name, such
// as a person's first and last name, which is theirs to keep. An entry's can be
// left from another list it was in.
function set(item, key, value) {
  if (!item || typeof item !== "object") return;
  if (item instanceof Entry || item[key] === undefined) item[key] = value;
}

module.exports = function (list) {
  if (!Array.isArray(list)) return [];

  const len = list.length;

  if (len > 0) set(list[0], "first", true);
  if (len > 0) set(list[len - 1], "last", true);
  if (len > 2) set(list[len - 2], "penultimate", true);

  for (let i = 0; i < len; i++) set(list[i], "position", i + 1); // 1-based index

  return list;
};
