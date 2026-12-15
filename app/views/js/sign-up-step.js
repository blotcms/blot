// Sign up's steps after the payment (dashboard/sign-up/password.html): a
// press of the button shows it working until the next page, as the payment
// step's does (js/sign-up-form.js), and can't be sent twice meanwhile. The
// browser checks the fields first: an empty one never reaches here.

document.querySelectorAll("form[data-sign-up-step]").forEach((form) => {
  const button = form.querySelector('input[type="submit"]');
  const errorLine = form.querySelector("[data-sign-up-error]");

  if (!button) return;

  let submitting = false;

  function working(on) {
    submitting = on;
    button.classList.toggle("working", on);
    button.disabled = on;
    form.setAttribute("aria-busy", on ? "true" : "false");
  }

  form.addEventListener("submit", (event) => {
    if (submitting) return event.preventDefault();
    working(true);
  });

  // Back to this page from the next, as the browser kept it
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) working(false);
  });

  // What went wrong goes once it's being put right
  form.addEventListener("input", () => {
    if (errorLine) errorLine.hidden = true;
  });
});
