require("../../../app/templates");
const clfdate = require("../../../app/helper/clfdate");

module.exports = function () {
  beforeAll(async function () {
    console.log(clfdate(), "[tests] Building global templates");
    await require("../../../app/templates")({ watch: false });
    console.log(clfdate(), "[tests] Built global templates");
  }, 15 * 1000);
};
