module.exports = function desnake(str) {
  // Not always a string: a template's options can be numbers, say
  str = String(str ?? "")
    .split("_")
    .join(" ");
  return str.charAt(0).toUpperCase() + str.slice(1);
};
