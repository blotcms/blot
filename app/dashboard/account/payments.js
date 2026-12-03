const Express = require("express");
const paymentHistory = require("./util/paymentHistory");

const Payments = new Express.Router();

const PER_PAGE = 24;
const BASE_URL = "/sites/account/payments";

Payments.get("/", async function (req, res, next) {
  try {
    const { payments, failed } = await paymentHistory(req.user);

    const requested = parseInt(req.query.page, 10);
    const pages = Math.max(1, Math.ceil(payments.length / PER_PAGE));
    const page = requested > 1 ? Math.min(requested, pages) : 1;
    const shown = payments.slice((page - 1) * PER_PAGE, page * PER_PAGE);

    res.render("dashboard/account/payments", {
      title: "Payments",
      payments: shown,
      hasPayments: shown.length > 0,
      // Say there are none only once Stripe and PayPal have both answered
      empty: !payments.length && !failed,
      failed,
      paginated: pages > 1,
      newerURL:
        page > 2 ? `${BASE_URL}?page=${page - 1}` : page === 2 ? BASE_URL : "",
      olderURL: page < pages ? `${BASE_URL}?page=${page + 1}` : "",
    });
  } catch (err) {
    next(err);
  }
});

module.exports = Payments;
