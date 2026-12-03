// The three steps of signing up, for the stepper at the top of each page's
// card (views/dashboard/sign-up/sign-up-steps.html): pay on the sign-up
// form, choose a password (or an email, when already paid), then name the
// first site (dashboard/account/create-site.js)
const LABELS = ["Subscribe", "Account", "Website"];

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
