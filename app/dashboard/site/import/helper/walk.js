const fs = require("fs-extra");
const join = require("path").join;

module.exports = function walk(dir) {
  let results = [];
  fs.readdirSync(dir).forEach(function (file) {
    file = join(dir, file);
    const stat = fs.statSync(file);
    if (stat && stat.isDirectory()) {
      results = results.concat(walk(file));
    } else {
      results.push(file);
    }
  });
  return results;
};
