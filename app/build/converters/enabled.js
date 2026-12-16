const converters = require("./index");
const normalizeConverters =
  require("../../models/blog/util/converters").normalize;

module.exports = function enabledConverters(blog) {
  const preferences = normalizeConverters(blog && blog.converters);

  return converters.filter(function (converter) {
    return preferences[converter.id] !== false;
  });
};
