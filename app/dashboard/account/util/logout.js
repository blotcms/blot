module.exports = async function (req, res, next) {
  try {
    res.clearCookie("signed_into_blot", { domain: "", path: "/" });
    // Same attributes as the cookie, or the browser ignores the clear
    res.clearCookie("__Host-sid", {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: true,
    });
    // The name before the rename, for browsers that still hold one
    res.clearCookie("connect.sid", { domain: "", path: "/" });

    if (req.session) {
      await new Promise(function (resolve, reject) {
        req.session.destroy(function (err) {
          if (err) return reject(err);
          resolve();
        });
      });
    }
  } catch (err) {
    return next(err);
  }

  next();
};
