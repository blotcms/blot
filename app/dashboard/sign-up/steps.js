// The steps of signing up, named as the buttons that lead to them, for the
// stepper at the top of each page's card (views/dashboard/sign-up/
// sign-up-header.html): Sign up is the payment form, Create account the
// password (or email, when already paid), Create website the first site
// (dashboard/account/create-site.js)
const LABELS = ["Sign up", "Create account", "Create website"];

module.exports = function signupSteps(current) {
  return LABELS.map((label, i) => {
    const step = i + 1;
    const state =
      step < current ? "done" : step === current ? "current" : "upcoming";
    return {
      label,
      state,
      ariaCurrent: state === "current" ? "step" : "false",
      done: state === "done",
    };
  });
};
