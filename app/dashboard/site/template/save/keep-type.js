// A form sends every value as text. Where the setting, or one of its options,
// is a number, the saved value stays one, so package.json keeps "columns": 2.
module.exports = function keepType(value, examples) {
  const wasNumber = examples.some((example) => typeof example === "number");
  const isNumber = typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value);

  if (!wasNumber || !isNumber || examples.includes(value)) return value;

  return Number(value);
};
