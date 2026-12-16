const url = require("url");

// As the dashboard does: the blog is set to the git client, then its
// repository is set up from its folder. Calls back with the clone URL.
module.exports = function setClientToGit(user, blog, port, callback) {
  let repoUrl;

  require("../../../../models/blog")
    .set(blog.id, { client: "git" })
    .then(function () {
      blog.client = "git";

      return require("../../create")(blog);
    })
    .then(function () {
      return require("../../database").getToken(blog.owner);
    })
    .then(function (token) {
      repoUrl = url.format({
        auth: user.email + ":" + token,
        protocol: "http",
        hostname: "127.0.0.1",
        port: port,
        pathname: "/clients/git/end/" + blog.handle + ".git",
      });

      callback(null, repoUrl);
    }, callback);
};
