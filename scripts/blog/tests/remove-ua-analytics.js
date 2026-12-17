describe("remove-ua-analytics", function () {
  const { matches, disabled } = require("../remove-ua-analytics");

  const blog = (analytics) => ({ plugins: { analytics } });
  const google = (trackingID, enabled = true) =>
    blog({
      enabled,
      options: { provider: { Google: "selected" }, trackingID },
    });

  it("matches an enabled Google plugin with a UA- ID", function () {
    expect(matches(google("UA-12345-1"))).toBe(true);
    expect(matches(google("  ua-12345-1 "))).toBe(true);
  });

  it("leaves GA4 IDs, other providers and empty IDs alone", function () {
    expect(matches(google("G-ABC123"))).toBe(false);
    expect(matches(google(""))).toBe(false);
    expect(
      matches(
        blog({
          enabled: true,
          options: { provider: { Fathom: "selected" }, trackingID: "UA-1" },
        })
      )
    ).toBe(false);
  });

  it("matches a disabled plugin that still stores a UA- ID", function () {
    expect(matches(google("UA-12345-1", false))).toBe(true);
  });

  it("finds nothing once the ID is cleared, so a re-run changes nothing", function () {
    expect(matches({ plugins: disabled(google("UA-1").plugins) })).toBe(false);
    expect(matches({ plugins: {} })).toBe(false);
    expect(matches({})).toBe(false);
  });

  it("switches the plugin off and keeps other plugins", function () {
    const plugins = { ...google("UA-1").plugins, comments: { enabled: true } };
    const result = disabled(plugins);

    expect(result.analytics).toEqual({
      enabled: false,
      options: { provider: { None: "selected" }, trackingID: "" },
    });
    expect(result.comments).toEqual({ enabled: true });
    expect(matches({ plugins: result })).toBe(false);
  });
});
