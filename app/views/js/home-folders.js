// The homepage's template cards show their folder on hover (css/home.css).
// The page carries no folder windows: each card has an empty box naming its
// template (index.html), and the first time someone points at or focuses a
// card this adds a picture of its folder (scripts/documentation/
// render-windows.js) in the visitor's skin (<html data-os>, mac where there
// is no picture for theirs) and colour scheme. A picture's URL carries its
// own version, so the versions come from folder-windows.json (documentation/
// build/folder-windows.js), fetched once the page has loaded.

// The folder is 60% of the card, whose sizes are the screenshot's in
// index.html, and the picture 116% of the folder (its shadow's margin,
// css/home.css): 69.6% of the card
const SIZES =
  "(max-width: 768px) calc(60.97vw - 25.06px), (max-width: 1080px) 127px, calc(18.27vw - 20.88px)";

const carousel = document.querySelector("[data-folder-windows]");

if (carousel) {
  const manifest = carousel.getAttribute("data-folder-windows");
  let versions = null;

  // The map, fetched once; a failed fetch is tried again on the next hover
  const load = () => {
    if (!versions)
      versions = fetch(manifest)
        .then((response) => (response.ok ? response.json() : {}))
        .catch(() => {
          versions = null;
          return {};
        });
    return versions;
  };

  const url = (slug, name, version) =>
    `${new URL(manifest, location.href).origin}/documentation/v-${version}/images/folders/${slug}/${name}.avif`;

  const show = async (folder) => {
    const slug = folder.getAttribute("data-folder");
    const files = (await load())[slug];
    if (!files || folder.querySelector("img")) return;

    const theme = window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
    const os = document.documentElement.dataset.os;
    const has = (os) =>
      Object.keys(files).some((name) => name.startsWith(`${os}-${theme}-`));
    const prefix = `${has(os) ? os : "mac"}-${theme}-`;

    const img = document.createElement("img");
    img.alt = "";
    img.decoding = "async";
    img.sizes = SIZES;
    img.srcset = Object.keys(files)
      .filter((name) => name.startsWith(prefix))
      .map(
        (name) =>
          `${url(slug, name, files[name])} ${name.slice(prefix.length)}w`
      )
      .join(", ");
    // Fades in as it loads (partials/head.html, css/fade.css), and only
    // then does the card's screenshot give way to it (css/home.css)
    img.setAttribute("data-fade", "");
    img.addEventListener("load", () => {
      const card = folder.closest(".home-template");
      if (card) card.classList.add("is-folder-ready");
    });
    folder.append(img);
  };

  const point = (event) => {
    const card = event.target.closest && event.target.closest(".home-template");
    const folder = card && card.querySelector("[data-folder]");
    if (folder) show(folder);
  };

  carousel.addEventListener("pointerover", point, { passive: true });
  carousel.addEventListener("focusin", point);

  if (document.readyState === "complete") load();
  else window.addEventListener("load", load, { once: true });
}
