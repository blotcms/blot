const converters = [
  require("./html"),
  require("./img"),
  require("./webloc"),
  require("./gdoc"),
  require("./docx"),
  require("./rtf"),
  require("./odt"),
  require("./org"),
  require("./markdown"),
];

module.exports = converters;

converters.forEach(function (converter) {
  if (!converter.id || typeof converter.id !== "string") {
    throw new Error("Converter missing stable id");
  }
});
