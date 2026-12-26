const isActive = require("../is_active");

describe("is_active", function () {
  async function getLambda(url) {
    const factory = await isActive({ url: url }, {});
    return factory();
  }

  it("marks the current page as active", async function () {
    const lambda = await getLambda("/about");
    expect(lambda("/about")).toEqual("active");
  });

  it("leaves other pages unmarked", async function () {
    const lambda = await getLambda("/about");
    expect(lambda("/contact")).toEqual("");
  });

  it("normalizes trailing slashes and case before comparing", async function () {
    const lambda = await getLambda("/About/");
    expect(lambda("/about")).toEqual("active");
  });

  it("treats an empty request url as the homepage", async function () {
    const lambda = await getLambda("");
    expect(lambda("/")).toEqual("active");
  });

  it("reads a path held in a variable", async function () {
    const template = "{{#is_active}}{{link}}{{/is_active}}";
    const is_active = await isActive({ url: "/about" }, {});
    const render = (link) =>
      require("mustache").render(template, { is_active, link });

    expect(render("/about")).toEqual("active");
    expect(render("/contact")).toEqual("");
  });
});
