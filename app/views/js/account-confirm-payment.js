// confirm-payment.html: the bank wants 3D Secure. Stripe.js shows its check
// over this page, then the form posts the intent back whatever the outcome,
// and the server reads the intent's status from Stripe. In both the
// dashboard and documentation bundles, since sign-up renders the page in
// the documentation layout.
const form = document.getElementById("confirm-payment");

if (form && window.Stripe && form.dataset.stripeKey) {
  const stripe = window.Stripe(form.dataset.stripeKey);
  const secret = form.dataset.clientSecret;

  const confirmation =
    form.dataset.intentType === "setup"
      ? stripe.confirmCardSetup(secret)
      : stripe.confirmCardPayment(secret);

  const submit = function () {
    form.submit();
  };

  confirmation.then(submit, submit);
}
