describe("template", function () {
  require("./setup")({ createTemplate: true, createView: true });

  const getView = require("../index").getView;

  it("gets a view", async function () {
    const test = this;
    const savedView = await getView(test.template.id, test.view.name);
    expect(savedView.name).toEqual(test.view.name);
    expect(savedView.content).toEqual(test.view.content);
  });

  it("returns an error for a non-existent view", async function () {
    const test = this;
    let savedView;
    try {
      savedView = await getView(test.template.id, "");
      fail("should have thrown");
    } catch (err) {
      expect(err instanceof Error).toBe(true);
      expect(savedView).toBeFalsy();
    }
  });

  it("returns an error for a non-existent template", async function () {
    const test = this;
    let savedView;
    try {
      savedView = await getView("", test.view.name);
      fail("should have thrown");
    } catch (err) {
      expect(err instanceof Error).toBe(true);
      expect(savedView).toBeFalsy();
    }
  });

  it("returns a promise when called without a callback", async function () {
    const savedView = await getView(this.template.id, this.view.name);
    expect(savedView.name).toEqual(this.view.name);

    let error;
    try {
      await getView(this.template.id, "");
    } catch (e) {
      error = e;
    }
    expect(error instanceof Error).toBe(true);
  });

  it("finds the HTML file when a name without an extension matches several", async function () {
    const setView = require("../index").setView;

    for (const name of ["header.css", "header.html", "header.js"])
      await setView(this.template.id, { name, content: name });

    const view = await getView(this.template.id, "header");
    expect(view.name).toEqual("header.html");
  });
});
