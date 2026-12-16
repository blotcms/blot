const User = require("../../../app/models/user");
const randomString = require("./randomString");

module.exports = function (done) {
  const context = this;
  const fakePassword = "XXX-" + Date.now();
  const fakeEmail = randomString(20) + "@example.com";
  let finished = false;
  const timeout = setTimeout(function () {
    finish(new Error("createUser timed out"));
  }, 10000);

  function finish(err) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    done(err);
  }

  User.hashPassword(fakePassword).then(function (passwordHash) {
    User.create(fakeEmail, passwordHash, {}, {}).then(function (user) {
      context.user = user;
      context.user.fakePassword = fakePassword;
      finish();
    }, finish);
  }, finish);
};
