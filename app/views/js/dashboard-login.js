const form = document.querySelector(".authenticate-container form");

if (!form) {
  return;
}

const reset = form.querySelector("#reset");
const email = form.querySelector('input[name="email"]');

if (!reset || !email) {
  return;
}

const updateReset = function () {
  reset.href = "/sites/log-in/reset?email=" + encodeURIComponent(email.value);
};

email.addEventListener("change", updateReset);
email.addEventListener("input", updateReset);
