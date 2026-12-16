const tempDir = require("../../../app/helper/tempDir");
const fs = require("fs-extra");

module.exports = function (done) {
  const context = this;

  const tmp = tempDir() + this.blog.handle;

  context.tmp = tmp;

  fs.emptyDir(tmp, done);
};
