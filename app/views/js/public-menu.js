// The phone menu (partials/public-header.html), a native <details> that
// covers the window when open. details-dismiss.js closes it on Escape and
// when focus leaves it; this marks the page while it's open, so the page
// behind can't scroll and the header's Sign up gives way to the sheet's
// Create a website (partials/header.css). Hiding the page's overflow takes
// away its scrollbar, so where the page had one (a desktop browser's, not a
// phone's overlay) its gutter is kept, and the menu button doesn't move.

const menu = document.querySelector(".public-menu");

if (menu) {
  menu.addEventListener("toggle", function () {
    const html = document.documentElement;
    if (menu.open)
      html.classList.toggle(
        "public-menu-keep-gutter",
        window.innerWidth > html.clientWidth
      );
    html.classList.toggle("public-menu-open", menu.open);
  });
}
