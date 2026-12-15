// Inlined by the build (app/documentation/build/js.js) into
// partials/apple-pay-wait-script.html, inside sign up's form, so the wait
// for Apple Pay starts before the page is drawn: the form's own script is
// deferred. The form is the script's parent.
require("./apple-pay-wait").start(document.currentScript.parentNode);
