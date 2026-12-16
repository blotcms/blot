describe("system retrieve locals", function () {
  const parseTemplate = require("../../../../models/template/parseTemplate");
  const dictionary = require("..").dictionary;

  it("recognises every name blot can actually fetch", function () {
    const missing = Object.keys(dictionary).filter(function (name) {
      return !parseTemplate.isSystemRetrieveLocal(name);
    });

    // If this fails, a retrieve dictionary alias was added without teaching
    // parseTemplate.isSystemRetrieveLocal about it (retrieveAliases).
    expect(missing).toEqual([]);
  });
});
