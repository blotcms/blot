describe("Blog.validate", function () {
  const validate = require("../validate");

  // Create a test user and blog before each spec
  global.test.blog();

  it("resolves to the valid updates", async function () {
    const valid = await validate(this.blog.id, {
      title: "  A title ",
      timeZone: "Not/AZone",
      menu: [],
    });

    expect(valid.title).toEqual("A title");
    expect(valid.timeZone).toEqual("UTC");
    expect(valid.menu).toEqual([]);
  });

  it("rejects with an errors object keyed by field", async function () {
    let errors;

    try {
      await validate(this.blog.id, {
        title: "x".repeat(71),
        domain: "not a domain!",
      });
    } catch (err) {
      errors = err;
    }

    expect(errors.title).toEqual(jasmine.any(Error));
    expect(errors.title.message).toEqual("Choose a title under 70 characters");
    expect(errors.domain).toEqual("Please enter a valid hostname");
  });

  it("accepts no client or a client Blot has", async function () {
    const clients = require("clients");

    expect((await validate(this.blog.id, { client: "" })).client).toEqual("");
    expect((await validate(this.blog.id, { client: "git" })).client).toEqual(
      "git"
    );
    expect(Object.hasOwn(clients, "git")).toBe(true);
  });

  it("rejects a client Blot does not have", async function () {
    for (const client of ["nonsense", "constructor", "__proto__"]) {
      let errors;

      try {
        await validate(this.blog.id, { client });
      } catch (err) {
        errors = err;
      }

      expect(errors.client.message).toEqual("Please select a client");
    }
  });
});
