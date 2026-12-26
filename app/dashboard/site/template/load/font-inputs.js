const font = require("./util/font");

// The picker lists every font, and the list never changes while the process
// runs, so build it once
let pickerOptions;

const fontPickerOptions = () => {
  pickerOptions = pickerOptions || font("", {}).options;
  return pickerOptions;
};

const isObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

// The font pickers for a template's locals: keys containing _font or named
// exactly font, except the code font, which the syntax highlighter's page
// sets. Also used by documentation/build/templates.js for the pickers on
// the brochure's template pages.
function fontInputs(locals) {
  locals = locals || {};
  return (
    Object.keys(locals)
      .filter((key) => key.indexOf("_font") > -1 || key === "font")
      // "heading_font_size": 24 isn't a font, but "heading_font_2": { … } is
      .filter((key) => /(^|_)font$/.test(key) || isObject(locals[key]))
      .filter((key) => key !== "syntax_highlighter_font")
      .map((key) => font(key, locals[key]))
  );
}

module.exports = function (req, res, next) {
  const fonts = fontInputs(req.template.locals);

  res.locals.fonts = fonts;
  res.locals.singleFontInput = fonts.length === 1;

  // Only templates with a font setting (or a code font) show the picker
  if (fonts.length || req.template.locals.syntax_highlighter_font) {
    res.locals.fontPickerOptions = fontPickerOptions();
  }

  return next();
};

module.exports.fontInputs = fontInputs;
module.exports.fontPickerOptions = fontPickerOptions;
