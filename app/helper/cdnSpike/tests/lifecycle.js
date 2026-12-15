describe("cdnSpike lifecycle", function () {
  const { decide } = require("../lifecycle");

  const stored = { host: "www.example.com", edge: "www-example-com.host.x" };
  const blog = { id: "blog_1", domain: "www.example.com" };

  it("leaves a site that still matches its zone alone", function () {
    expect(decide(blog, stored, { domain: "www.example.com" })).toBe(null);
    expect(decide(blog, stored)).toBe(null);
  });

  it("takes the zone down for a disabled, unpaid or deleted site", function () {
    expect(decide({ ...blog, isDisabled: true }, stored).action).toBe(
      "teardown"
    );
    expect(decide({ ...blog, isUnpaid: true }, stored).action).toBe("teardown");
    expect(decide(null, stored).action).toBe("teardown");
  });

  it("takes the zone down when the domain changes away from its hostname", function () {
    const former = { domain: "www.example.com" };
    expect(decide({ ...blog, domain: "" }, stored, former).action).toBe(
      "teardown"
    );
    expect(
      decide({ ...blog, domain: "blog.example.com" }, stored, former).action
    ).toBe("teardown");
  });

  it("ignores a domain change that never involved the zone's hostname", function () {
    const former = { domain: "old.example.com" };
    expect(decide({ ...blog, domain: "" }, stored, former)).toBe(null);
  });

  it("moves the zone's origin when the handle changes", function () {
    const withHandle = { ...stored, handle: "old" };
    expect(decide({ ...blog, handle: "new" }, withHandle).action).toBe(
      "origin"
    );
    expect(decide({ ...blog, handle: "old" }, withHandle)).toBe(null);
  });

  it("sends a password-protected site to the proxy, and back", function () {
    expect(decide({ ...blog, accessVersion: "abc" }, stored).action).toBe(
      "lock"
    );
    expect(
      decide({ ...blog, accessVersion: "abc" }, { ...stored, locked: "1" })
    ).toBe(null);
    expect(decide(blog, { ...stored, locked: "1" }).action).toBe("unlock");
  });
});
