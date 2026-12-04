describe("geoip", function () {
  const fs = require("fs-extra");
  const geoip = require("helper/geoip");
  const { months } = require("helper/geoip/update");

  afterEach(function () {
    geoip._reset();
  });

  it("answers null without its database", async function () {
    if (await fs.pathExists(geoip.FILE)) return pending("database present");

    expect(geoip.country("8.8.8.8")).toBeNull();
  });

  it("answers null for anything that isn't an address", function () {
    expect(geoip.country("")).toBeNull();
    expect(geoip.country(undefined)).toBeNull();
    expect(geoip.country("not an address")).toBeNull();
  });

  it("tries this month's download, then last month's", function () {
    expect(months(new Date("2026-12-01T03:00:00Z"))).toEqual([
      "2026-12",
      "2026-11",
    ]);
    expect(months(new Date("2027-01-15T00:00:00Z"))).toEqual([
      "2027-01",
      "2026-12",
    ]);
  });
});
