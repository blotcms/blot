describe("template", function () {
  require("./setup")();
  const makeID = require("../index").makeID;

  it("exposes a makeID method which generates a template ID", function () {
    const test = this;
    console.log(test);
    expect(makeID(test.blog.id, "example")).toEqual(test.blog.id + ":example");
  });
});
