const pane = require("../index");
const options = require("../lib/options");

describe("pane shadow option", function () {
  let warn;
  beforeEach(function () {
    options.reset();
    warn = spyOn(console, "warn");
  });

  const soft = (html) => /class="pane[^"]*\bpane-soft\b/.test(html);

  it("marks every kind of window soft when asked", function () {
    expect(soft(pane.folder("a.txt", { shadow: "soft" }).html)).toBe(true);
    expect(
      soft(pane.folder("a.txt", { shadow: "soft", view: "icons" }).html)
    ).toBe(true);
    expect(soft(pane.text("hi", { shadow: "soft" }).html)).toBe(true);
    expect(soft(pane.code("hi", { shadow: "soft" }).html)).toBe(true);
    expect(soft(pane.browser({ html: "<p>hi</p>", shadow: "soft" }).html)).toBe(
      true
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps the window's own shadow by default and for other values", function () {
    expect(soft(pane.folder("a.txt", {}).html)).toBe(false);
    expect(soft(pane.text("hi").html)).toBe(false);
    expect(soft(pane.browser({ html: "<p>hi</p>" }).html)).toBe(false);
    expect(soft(pane.folder("a.txt", { shadow: "hard" }).html)).toBe(false);
  });

  it("draws the soft shadow from its own token, scaled", function () {
    const { css } = pane.assets();
    expect(css).toContain(".pane-soft{box-shadow:var(--sh-soft)}");
    expect(css).toContain("calc(12px*var(--pane-shadow-scale,1))");
  });
});
