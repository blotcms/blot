// The PayPal button on the restart page (dashboard/account/restart-paypal):
// it starts a new subscription, which the server links to the account
const restartPaypal = document.getElementById("restart-paypal");

if (restartPaypal && window.paypal && window.paypal.Buttons) {
  const planId = restartPaypal.dataset.paypalPlanId;
  const quantity = restartPaypal.dataset.paypalQuantity;
  const startTime = restartPaypal.dataset.paypalStartTime;
  const customId = restartPaypal.dataset.paypalCustomId;
  const redirectUrl = restartPaypal.dataset.paypalRedirectUrl;

  if (planId && quantity && customId && redirectUrl) {
    window.paypal
      .Buttons({
        createSubscription: function (data, actions) {
          // The account, which the server checks the subscription against
          const options = {
            plan_id: planId,
            quantity: quantity,
            custom_id: customId,
          };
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
        // The page may have sat open past the start date: a reload moves it
        onError: function () {
          restartPaypal.innerHTML =
            "<p>PayPal couldn’t start the subscription. Please reload the page and try again.</p>";
        },
      })
      .render("#restart-paypal-button");
  }
}
