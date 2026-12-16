// Example usage:
// var is = Is(function(x,y){return x + y});
// is(1,2,3); // succeed
// is(1,2,4); // will raise exception

module.exports = function Is(doThis) {
  return function () {
    const args = Array.prototype.slice.call(arguments);
    const expected = args.slice(-1)[0];
    const inputs = args.slice(0, -1);
    const result = doThis.apply(this, inputs);

    expect(expected).toEqual(
      result,
      `
----------------------------------------------------------
Input: '${inputs}'
Expected: '${expected}'
Result: '${result}'
----------------------------------------------------------`
    );
  };
};
