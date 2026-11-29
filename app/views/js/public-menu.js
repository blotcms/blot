// The phone menu (partials/public-header.html), a native <details> that
// covers the window when open. details-dismiss.js closes it on Escape and
// when focus leaves it; this marks the page while it's open, so the page
// behind can't scroll and the header's Sign up gives way to the sheet's
// Create a website (partials/header.css).

const menu = document.querySelector(".public-menu");

if (menu) {
  menu.addEventListener("toggle", function () {
    document.documentElement.classList.toggle("public-menu-open", menu.open);
  });
}
