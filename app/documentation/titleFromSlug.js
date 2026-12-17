const capitalize = require("../helper/capitalize");

module.exports = function (str) {
  return capitalize(str.split("-").join(" "));
};
