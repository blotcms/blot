describe("template settings", function () {
  const indexInputs = require("../load/index-inputs");
  const navigationInputs = require("../load/navigation-inputs");
  const syntaxHighlighter = require("../load/syntax-highlighter");
  const urlInputs = require("../load/url-inputs");
  const keepType = require("../save/keep-type");

  function load(loader, locals) {
    const res = { locals: {} };
    const next = jasmine.createSpy("next");
    loader({ template: { locals } }, res, next);
    expect(next).toHaveBeenCalledWith();
    return res.locals;
  }

  it("loads settings of the wrong type", function () {
    load(navigationInputs, {
      navigation_style: "a",
      navigation_style_options: null,
    });
    load(indexInputs, { columns: "2", columns_options: [1, 2, "", null] });
    load(syntaxHighlighter, { syntax_highlighter: null });
    load(urlInputs, { _url: "" });
    load(indexInputs, { "": true });
  });

  it("keeps a number a number when it is saved", function () {
    expect(keepType("3", [2])).toEqual(3);
    expect(keepType("3", ["2", 1, 2, 3])).toEqual(3);
    expect(keepType("3", ["2"])).toEqual("3");
    expect(keepType("wide", [2])).toEqual("wide");
    expect(keepType("", [2])).toEqual("");
  });
});
