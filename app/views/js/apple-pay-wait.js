// Whether a device's payment methods wait, unseen, for Stripe to say if it
// has Apple Pay (css/authenticate.css, .is-wallet-pending): a phone or
// tablet whose browser may have it. Shared by the inline script that starts
// the wait on sign up's page (js/apple-pay-wait-inline.js) and the form's
// own script (js/sign-up-form.js).

// The longest the methods wait
const WAIT_MS = 3000;

function mayHaveApplePay() {
  try {
    return Boolean(
      window.ApplePaySession &&
      window.ApplePaySession.canMakePayments() &&
      window.matchMedia("(pointer: coarse)").matches
    );
  } catch (err) {
    return false;
  }
}

// Starts the wait on a form, ended after WAIT_MS whatever happens. Marks
// the form as checked, so the form's script doesn't start it again once
// it has ended. Resolves to whether it started.
function start(form) {
  form.setAttribute("data-wallet-checked", "");
  if (!mayHaveApplePay()) return false;
  form.classList.add("is-wallet-pending");
  setTimeout(() => form.classList.remove("is-wallet-pending"), WAIT_MS);
  return true;
}

module.exports = { WAIT_MS, mayHaveApplePay, start };
