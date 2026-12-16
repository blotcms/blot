describe("formJSON ", function () {
  const formJSON = require("../formJSON");

  it("works", function () {
    const field1 = {
      "foo.baz": 1,
      "foo.bar": 2,
      "foo.bat.cat": 3,
      "foo.bat.bar": 4,
    };

    const model1 = {
      foo: {
        baz: "number",
        bar: "number",
        bat: {
          cat: "number",
          bar: "string",
        },
      },
    };

    const result1 = {
      foo: {
        baz: 1,
        bar: 2,
        bat: {
          cat: 3,
          bar: "4",
        },
      },
    };

    expect(formJSON(field1, model1)).toEqual(result1);
  });

  it("works again", function () {
    const field2 = {
      "foo.bar.1.title": "Hello",
      "foo.bar.1.url": "Bye",
      "foo.bar.1.id": "1",
      "foo.bar.2.title": "OK",
      "foo.bar.2.url": "GO",
      "foo.bar.2.id": "2",
    };

    const model2 = {
      foo: {
        bar: [{ id: "string", title: "string", url: "string" }],
      },
    };

    const expected2 = {
      foo: {
        bar: [
          { title: "Hello", url: "Bye", id: "1" },
          { title: "OK", url: "GO", id: "2" },
        ],
      },
    };

    expect(formJSON(field2, model2)).toEqual(expected2);
  });

  it("rejects fields containing prototype-polluting path segments", function () {
    const dangerousSegments = ["__proto__", "constructor", "prototype"];
    const injectedProperty = "formJSONPolluted";

    dangerousSegments.forEach(function (segment) {
      const fields = {
        "ordinary.dotted": "safe",
      };
      fields["target." + segment + "." + injectedProperty] = "injected";

      try {
        const result = formJSON(fields, {
          ordinary: { dotted: "string" },
          target: "object",
        });
        const unrelated = {};

        expect(Object.prototype[injectedProperty]).toBeUndefined();
        expect(unrelated[injectedProperty]).toBeUndefined();
        expect(result.ordinary.dotted).toBe("safe");
        expect(result.target).toBeUndefined();
      } finally {
        delete Object.prototype[injectedProperty];
      }
    });
  });
});
