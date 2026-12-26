const desnake = require("./util/desnake");

// The color pickers for a template's locals: any key containing _color.
// Also used by documentation/build/templates.js for the pickers on the
// brochure's template pages.
function colorInputs(locals) {
  return (
    Object.keys(locals || {})
      .filter((key) => key.indexOf("_color") > -1)
      // Not "invert_colors": true, or the list in "link_color_options"
      .filter(
        (key) => key.endsWith("_color") || typeof locals[key] === "string"
      )
      .map((key) => {
        return { key, value: locals[key], label: desnake(key) };
      })
  );
}

module.exports = function (req, res, next) {
  res.locals.colors = colorInputs(req.template.locals);
  return next();
};

module.exports.colorInputs = colorInputs;
