describe("font and color settings", function () {
  const { fontInputs } = require("../load/font-inputs");
  const { colorInputs } = require("../load/color-inputs");
  const keys = (inputs) => inputs.map(({ key }) => key);

  it("only treats fonts as fonts", function () {
    expect(
      keys(
        fontInputs({
          font: { id: "inter" },
          heading_font: {},
          heading_font_2: { id: "inter" },
          heading_font_size: 24,
          heading_font_options: ["a"],
          use_font_smoothing: true,
        })
      )
    ).toEqual(["font", "heading_font", "heading_font_2"]);
  });

  it("only treats colors as colors", function () {
    expect(
      keys(
        colorInputs({
          link_color: "#000000",
          link_color_dark: "#ffffff",
          link_color_options: ["#000000"],
          invert_colors: true,
        })
      )
    ).toEqual(["link_color", "link_color_dark"]);
  });
});
