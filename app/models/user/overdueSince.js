const stripeClients = require("../../helper/stripe");

// When an open invoice fell overdue, in epoch seconds: its due date when it
// was emailed (collection_method send_invoice gives the customer days to
// pay), otherwise when it was created and the card charge failed
function overdueAt(invoice) {
  return Math.max(invoice.created, invoice.due_date || 0);
}

// The oldest invoice of a subscription still open: the renewal that first
// failed, since later invoices stay drafts, or the oldest renewal emailed and
// never paid. Resolves to { id, created, overdueAt }, times in epoch seconds,
// or null if none is open.
async function firstOpenInvoice(subscriptionId) {
  let oldest = null;

  await stripeClients
    .client()
    .invoices.list({
      subscription: subscriptionId,
      status: "open",
      limit: 100,
    })
    .autoPagingEach(function (invoice) {
      if (oldest === null || overdueAt(invoice) < oldest.overdueAt)
        oldest = {
          id: invoice.id,
          created: invoice.created,
          overdueAt: overdueAt(invoice),
        };
    });

  return oldest;
}

// Whether the user's Stripe subscription is overdue: past_due while Stripe
// retries the renewal (or while an emailed invoice is past its due date),
// unpaid once it has given up
function overdueStatus(user) {
  const subscription = user && user.subscription;

  return Boolean(
    subscription &&
    subscription.id &&
    (subscription.status === "past_due" || subscription.status === "unpaid")
  );
}

// Stripe moves current_period_end on as soon as it issues a renewal, paid or
// not, so it can't say when the account went overdue. The oldest open
// invoice can. Resolves to that invoice (see firstOpenInvoice), or null if
// the user isn't overdue or no invoice is open.
async function openInvoice(user) {
  if (!overdueStatus(user)) return null;

  // Through the exports, so specs can stand in for Stripe
  return await module.exports.firstOpenInvoice(user.subscription.id);
}

// When the user went overdue, as epoch ms, or null (see openInvoice)
module.exports = async function overdueSince(user) {
  const invoice = await openInvoice(user);

  return invoice === null ? null : invoice.overdueAt * 1000;
};

module.exports.firstOpenInvoice = firstOpenInvoice;
module.exports.openInvoice = openInvoice;
module.exports.overdueStatus = overdueStatus;
