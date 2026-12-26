describe("date format control", function () {
  const dates = require("../load/dates");

  function load(locals) {
    const res = { locals: {} };
    dates({ blog: { timeZone: "UTC" }, template: { locals } }, res, () => {});
    return res.locals;
  }

  const selected = ({ displayFormats }) =>
    displayFormats
      .filter((format) => format.selected)
      .map(({ value }) => value);

  it("lists and selects a format of the template's own", function () {
    expect(selected(load({ date_display: "YYYY", hide_dates: false }))).toEqual(
      ["YYYY"]
    );
    expect(
      selected(load({ date_display: "D/M/Y", hide_dates: false }))
    ).toEqual(["D/M/Y"]);
  });

  it("only offers to hide dates if the template has hide_dates", function () {
    const without = load({ date_display: "D/M/Y" });
    const hides = ({ displayFormats, hide_dates_value }) =>
      displayFormats.some(({ value }) => value === hide_dates_value);

    expect(without.show_date_options).toBe(true);
    expect(hides(without)).toBe(false);
    expect(hides(load({ date_display: "D/M/Y", hide_dates: true }))).toBe(true);
    expect(load({}).show_date_options).toBe(false);
  });
});
