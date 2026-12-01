// The template cards' folder windows on /templates show the demo
// folder's first pictures as thumbnails on hover. The build keeps each
// picture's URL in data-pane-src (documentation/build/templates.js), so the
// cards cost no requests until someone points at, or tabs to, one: then that
// card's thumbnails load. The homepage shows pictures of the windows
// instead (js/home-folders.js).
(function () {
  function load(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    const card = target.closest(".home-template");
    if (!card) return;
    card.querySelectorAll("img[data-pane-src]").forEach(function (img) {
      // Only a URL the build wrote: this site's own, or an https address
      let url;
      try {
        url = new URL(img.getAttribute("data-pane-src"), location.href);
      } catch (e) {
        url = null;
      }
      if (url && (url.protocol === "https:" || url.origin === location.origin))
        img.src = url.href;
      img.removeAttribute("data-pane-src");
    });
  }

  document.addEventListener("pointerover", load, { passive: true });
  document.addEventListener("focusin", load);
})();
