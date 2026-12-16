describe("template", function () {
  require("./setup")({ createTemplate: true, createView: true });

  const createShareID = require("../index").createShareID;
  const getByShareID = require("../index").getByShareID;

  it("createShareID works", async function () {
    const test = this;
    const shareID = await createShareID(test.template.id);
    expect(typeof shareID).toEqual("string");
    const template = await getByShareID(shareID);
    expect(template.id).toEqual(test.template.id);
    expect(template.shareID).toEqual(shareID);
  });
});
