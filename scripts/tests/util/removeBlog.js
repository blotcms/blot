const Blog = require("../../../app/models/blog");

module.exports = function (done) {
  if (!this.blog || !this.blog.id) return done();
  const id = this.blog.id;

  Blog.remove(id).then(
    function () {
      done();
    },
    function (err) {
      if (err && err.message !== "No blog") {
        return done(err);
      }
      done();
    }
  );
};
