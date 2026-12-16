module.exports = function (done) {
  const User = require("../../../app/models/user");
  if (!this.user || !this.user.uid) {
    return done();
  }
  const uid = this.user.uid;
  let finished = false;
  const timeout = setTimeout(function () {
    finish(new Error("removeUser timed out"));
  }, 10000);

  function finish(err) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    done(err);
  }

  User.remove(uid).then(function () {
    finish();
  }, finish);
};
