// A closed account logs in until Blot deletes it, but may only restart,
// export or delete: everything else stays locked
describe("dashboard closed account", function () {
  const closedAccount = require("dashboard/util/closed-account");
  const DAY = 24 * 60 * 60 * 1000;

  function req(url) {
    return { originalUrl: url };
  }

  function cancelled(extra) {
    return Object.assign(
      {
        isDisabled: true,
        subscription: {
          status: "canceled",
          current_period_end: (Date.now() - 3 * DAY) / 1000,
        },
      },
      extra
    );
  }

  it("lets a closed account restart, export, delete and log out", function () {
    [
      "/sites/account/export",
      "/sites/account/subscription/restart",
      "/sites/account/subscription/restart/pay",
      "/sites/account/subscription/create",
      "/sites/account/subscription/delete",
      "/sites/account/log-out",
      "/sites/example/settings/export",
      "/sites/example/settings/export/status",
      "/sites/example/export/download/abc?x=1",
    ].forEach(function (url) {
      expect(closedAccount.allows(req(url)))
        .withContext(url)
        .toBe(true);
    });
  });

  it("keeps the rest of the dashboard locked", function () {
    [
      "/sites",
      "/sites/account",
      "/sites/account/email",
      "/sites/account/create-site",
      "/sites/example",
      "/sites/example/settings",
      "/sites/example/settings/exporter",
      "/sites/example/template/export",
    ].forEach(function (url) {
      expect(closedAccount.allows(req(url)))
        .withContext(url)
        .toBe(false);
    });
  });

  it("is an account closed after its cancelled subscription ended", function () {
    expect(closedAccount.isClosed(cancelled())).toBe(true);
  });

  it("is not an open, paused, overdue or hand-disabled account", function () {
    expect(closedAccount.isClosed(cancelled({ isDisabled: false }))).toBe(
      false
    );

    const paused = cancelled();
    paused.subscription.pause_collection = { behavior: "void" };
    expect(closedAccount.isClosed(paused)).toBe(false);

    expect(
      closedAccount.isClosed({
        isDisabled: true,
        subscription: { status: "unpaid" },
      })
    ).toBe(false);

    expect(closedAccount.isClosed({ isDisabled: true, subscription: {} })).toBe(
      false
    );
  });
});
