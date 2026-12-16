describe("user overdueSince", function () {
  const stripeClients = require("../../../helper/stripe");
  const overdueSince = require("../overdueSince");
  const removal = require("../removal");

  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();

  function seconds(ms) {
    return Math.floor(ms / 1000);
  }

  // Stands in for Stripe's list of the subscription's open invoices
  function openInvoices(invoices) {
    const list = jasmine.createSpy("list").and.returnValue({
      autoPagingEach: async function (fn) {
        invoices.forEach(fn);
      },
    });
    stripeClients._set({ client: { invoices: { list: list } } });
    return list;
  }

  afterEach(function () {
    stripeClients._set({ client: null });
  });

  function user(status) {
    return {
      uid: "user_overdue_since",
      subscription: {
        id: "sub_1",
        status: status,
        // Stripe moved this on when it issued the renewal
        current_period_end: seconds(now + 300 * DAY),
      },
    };
  }

  it("dates a past due subscription from its oldest open invoice", async function () {
    const list = openInvoices([
      { id: "in_new", created: seconds(now - 30 * DAY) },
      { id: "in_old", created: seconds(now - 400 * DAY) },
    ]);

    expect(await overdueSince(user("past_due"))).toBe(
      seconds(now - 400 * DAY) * 1000
    );
    expect(list).toHaveBeenCalledWith({
      subscription: "sub_1",
      status: "open",
      limit: 100,
    });
  });

  it("dates an emailed invoice from its due date", async function () {
    openInvoices([
      {
        id: "in_1",
        created: seconds(now - 60 * DAY),
        due_date: seconds(now - 30 * DAY),
      },
    ]);

    expect(await overdueSince(user("past_due"))).toBe(
      seconds(now - 30 * DAY) * 1000
    );
  });

  it("looks up nothing for a subscription that isn't overdue", async function () {
    const list = openInvoices([]);

    expect(await overdueSince(user("active"))).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  it("puts a past due account a year behind into the deletion flow", async function () {
    openInvoices([{ id: "in_1", created: seconds(now - 330 * DAY) }]);

    const details = await removal.overdueFor(user("past_due"));

    expect(details.overdue).toBe(true);
    expect(details.phase).toBe("deletion_flow");
    expect(details.invoiceId).toBe("in_1");
  });
});
