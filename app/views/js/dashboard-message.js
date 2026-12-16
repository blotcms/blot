// Dismiss a flash message (partials/message.html) without reloading the page
document.addEventListener("click", function (e) {
  const button = e.target.closest && e.target.closest("[data-dismiss-message]");
  const message = button && button.closest(".flash");
  if (message) message.hidden = true;
});
