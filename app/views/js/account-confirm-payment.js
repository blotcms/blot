// confirm-payment.html: the bank wants 3D Secure. Stripe.js shows its check
// over this page, then the form posts the intent back whatever the outcome,
// and the server reads the intent's status from Stripe. In both the
// dashboard and documentation bundles, since sign-up renders the page in
// the documentation layout.
var form = document.getElementById("confirm-payment");

if (form && window.Stripe && form.dataset.stripeKey) {
  var stripe = window.Stripe(form.dataset.stripeKey);
  var secret = form.dataset.clientSecret;

  var confirmation =
    form.dataset.intentType === "setup"
      ? stripe.confirmCardSetup(secret)
      : stripe.confirmCardPayment(secret);

  var submit = function () {
    form.submit();
  };

  confirmation.then(submit, submit);
}
