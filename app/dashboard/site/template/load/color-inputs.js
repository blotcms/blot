const desnake = require("./util/desnake");

// The color pickers for a template's locals: any key containing _color.
// Also used by documentation/build/templates.js for the pickers on the
// brochure's template pages.
function colorInputs(locals) {
  return Object.keys(locals || {})
    .filter((key) => key.indexOf("_color") > -1)
    .map((key) => {
      return { key, value: locals[key], label: desnake(key) };
    });
}

module.exports = function (req, res, next) {
  res.locals.colors = colorInputs(req.template.locals);
  return next();
};

module.exports.colorInputs = colorInputs;
