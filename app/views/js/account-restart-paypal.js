// The PayPal button on the restart page (dashboard/account/restart-paypal):
// it starts a new subscription, which the server links to the account
const restartPaypal = document.getElementById("restart-paypal");

if (restartPaypal && window.paypal && window.paypal.Buttons) {
  const planId = restartPaypal.dataset.paypalPlanId;
  const quantity = restartPaypal.dataset.paypalQuantity;
  const startTime = restartPaypal.dataset.paypalStartTime;
  const redirectUrl = restartPaypal.dataset.paypalRedirectUrl;

  if (planId && quantity && redirectUrl) {
    window.paypal
      .Buttons({
        createSubscription: function (data, actions) {
          const options = { plan_id: planId, quantity: quantity };
          // Starts when the current subscription's paid period ends
          if (startTime) options.start_time = startTime;
          return actions.subscription.create(options);
        },
        onApprove: function (data) {
          restartPaypal.innerHTML = "<p>Confirming your subscription…</p>";
          window.location.href =
            redirectUrl +
            "?subscriptionID=" +
            encodeURIComponent(data.subscriptionID);
        },
      })
      .render("#restart-paypal-button");
  }
}
