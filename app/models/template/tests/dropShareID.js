describe("template", function () {
  require("./setup")({ createTemplate: true, createView: true });

  const createShareID = require("../index").createShareID;
  const dropShareID = require("../index").dropShareID;
  const client = require("models/client");

  it("dropShareID works", async function () {
    const test = this;
    const shareID = await createShareID(test.template.id);
    expect(typeof shareID).toEqual("string");
    await dropShareID(shareID);
    const result = await client.keys("*" + shareID + "*");
    expect(result).toEqual([]);
  });
});
