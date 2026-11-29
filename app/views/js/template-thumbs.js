// The template cards' folder windows (homepage and /templates) show the demo
// folder's first pictures as thumbnails on hover. The build keeps each
// picture's URL in data-pane-src (documentation/build/templates.js), so the
// cards cost no requests until someone points at, or tabs to, one: then that
// card's thumbnails load.
(function () {
  function load(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    const card = target.closest(".home-template");
    if (!card) return;
    card.querySelectorAll("img[data-pane-src]").forEach(function (img) {
      img.src = img.getAttribute("data-pane-src");
      img.removeAttribute("data-pane-src");
    });
  }

  document.addEventListener("pointerover", load, { passive: true });
  document.addEventListener("focusin", load);
})();
