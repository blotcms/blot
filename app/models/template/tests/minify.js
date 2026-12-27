describe("template minify", function () {
  const vm = require("vm");
  const { minifyJS } = require("../util/minify");

  it("keeps scripts on the same page from breaking each other", async function () {
    const page = vm.createContext({});
    page.window = page;

    const scripts = [
      "window.load = async (name) => 'loaded ' + name;",
      "window.merge = (a, b) => ({ ...a, ...b });",
      "class T { #x = 1; async get() { return this.#x; } } window.t = new T();",
    ];

    for (const script of scripts)
      vm.runInContext(await minifyJS(script), page, { timeout: 1000 });

    expect(await page.load("a")).toEqual("loaded a");
    expect(page.merge({ a: 1 }, { b: 2 }).b).toEqual(2);
    expect(await page.t.get()).toEqual(1);
  });

  it("keeps import.meta and a module's top-level await", async function () {
    const script = 'const url = new URL("./a.js", import.meta.url);\nawait 1;';
    const minified = await minifyJS(script);

    expect(minified).toContain("import.meta.url");
    expect(minified.length).toBeLessThan(script.length);
  });

  it("returns a script it can't parse as it was", async function () {
    spyOn(console, "error");
    expect(await minifyJS("const = 1;")).toEqual("const = 1;");
  });
});
