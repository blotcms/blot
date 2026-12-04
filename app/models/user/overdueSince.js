var stripeClients = require("helper/stripe");

// The oldest invoice of a subscription still open: the renewal that first
// failed, since later invoices stay drafts. Resolves to { id, created } with
// created in epoch seconds, or null if none is open.
async function firstOpenInvoice(subscriptionId) {
  var oldest = null;

  await stripeClients
    .client()
    .invoices.list({
      subscription: subscriptionId,
      status: "open",
      limit: 100,
    })
    .autoPagingEach(function (invoice) {
      if (oldest === null || invoice.created < oldest.created)
        oldest = { id: invoice.id, created: invoice.created };
    });

  return oldest;
}

// Stripe rolls current_period_end forward on unpaid subscriptions, so it can't
// say when the account went overdue. The renewal that first failed stays
// `open` (later invoices are drafts), so its creation time is the answer.
// Resolves to epoch ms, or null if the user isn't unpaid or no open
// invoice exists.
module.exports = async function overdueSince(user) {
  var subscription = user && user.subscription;

  if (!subscription || subscription.status !== "unpaid" || !subscription.id)
    return null;

  var oldest = await firstOpenInvoice(subscription.id);

  return oldest === null ? null : oldest.created * 1000;
};

module.exports.firstOpenInvoice = firstOpenInvoice;
