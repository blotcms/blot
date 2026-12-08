const cdnSpike = require("helper/cdnSpike");

// The CDN prototype's switch on the Flags page (#3259). Only the blog the
// prototype is fenced to has it, and only the Flags form sends it.
module.exports = async (req, res, next) => {
  const value = req.body && req.body.cdnSpike;
  if (value === undefined || !cdnSpike.fenced(req.blog.id)) return next();

  try {
    await cdnSpike.setEnabled(req.blog.id, value === "on");
  } catch (err) {
    return next(err);
  }

  delete req.body.cdnSpike;
  next();
};
