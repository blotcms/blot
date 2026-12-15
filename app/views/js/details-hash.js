// A link to a question that is a closed <details> (/pricing#cancel) opens
// it, on load and when the hash changes on the page
function openTarget() {
  if (!location.hash) return;
  let target;
  try {
    target = document.querySelector(location.hash);
  } catch (e) {
    return;
  }
  if (target && target.tagName === "DETAILS") target.open = true;
}

openTarget();
window.addEventListener("hashchange", openTarget);
