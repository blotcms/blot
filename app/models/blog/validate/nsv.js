const ensure = require("../../../helper/ensure");
const fs = require("fs");
const _ = require("lodash");

module.exports = function parse(path) {
  ensure(path, "string");

  const _list = fs.readFileSync(path).toString().split("\n");

  const list = [];

  for (const i in _list) {
    const item = _list[i];

    if (item === "") continue;

    if (item.indexOf("#") === 0) continue;

    list.push(item);
  }

  return _.uniq(list);
};
