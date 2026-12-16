// A form's redirect field must only send people to this site
describe("safeRedirect", function () {
  const safeRedirect = require("../safe-redirect");
  const fallback = "/sites/example/settings";

  it("keeps paths on this site", function () {
    expect(safeRedirect("/sites/a/folder/My Posts", fallback)).toBe(
      "/sites/a/folder/My Posts"
    );
    expect(safeRedirect("https://blot.im/sites/a", fallback, "blot.im")).toBe(
      "https://blot.im/sites/a"
    );
  });

  it("rejects other sites", function () {
    [
      "//evil.com",
      "/\\evil.com",
      "/%5Cevil.com",
      "/\t/evil.com",
      "https://evil.com",
      "javascript:alert(1)",
      "evil.com",
    ].forEach(function (target) {
      expect(safeRedirect(target, fallback, "blot.im")).toBe(fallback);
    });
  });
});
