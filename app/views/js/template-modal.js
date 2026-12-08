// A template's page (templates/template.html) opens over the list of
// templates it was picked from, as a modal: the address changes to the
// template's, and closing it (the x, Escape or the browser's back button)
// goes back to the list as it was left. The arrows, and the arrow keys,
// step through the cards
// of the list it was opened from (a category's list keeps to that
// category) and replace the address rather than adding to the history, so
// closing still returns to the list. Visited directly, the page is the
// plain page: its arrows follow every template and the x leads to
// /templates.
//
// Pointing at a card (or focusing or touching it) starts fetching its page
// and loading its screenshot and folder pictures. A click opens the modal
// at once, its grey cards blocked out under the template's name; the page
// takes their place when it arrives, and the screenshot and the folder each
// fade in once their pictures have loaded in full (css/blot.css).

const safeURL = require("./safe-url");

// A template's card; Make your own template, last on /templates
// (templates/template-list.html), leads to /developers instead
const CARD = "a.home-template:not(.home-template-developers)";

// A picture that never loads doesn't keep its card empty for long
const PICTURES_TIMEOUT = 8000;

const CUSTOMISE = "[data-template-customise]";
let customiseRequested = false;

// A template's colours and fonts to try (js/template-customise.js), in its
// own bundle, loaded the first time a page with them is shown. They are
// styled by the site's stylesheet (css/blot.css), so they work, as radio
// buttons, before it runs
function customise(root) {
  const controls = root && root.querySelector(CUSTOMISE);
  if (!controls) return;

  if (typeof window.blotTemplateCustomise === "function") {
    window.blotTemplateCustomise(root);
    return;
  }

  // The bundle sets up every page with them in the document once it runs
  if (customiseRequested) return;
  customiseRequested = true;

  const element = document.createElement("script");
  element.src = safeURL(controls.getAttribute("data-script"));
  element.async = true;
  document.head.appendChild(element);
}

let dialog = null;
let opener = null;
let openerTitle = "";
let cards = [];
let loading = 0;

// Each template page's HTML as it's fetched, by address
const pages = new Map();

function supported() {
  return (
    typeof HTMLDialogElement === "function" &&
    typeof DOMParser === "function" &&
    typeof window.fetch === "function" &&
    typeof history.pushState === "function"
  );
}

// Fetches a template's page once, and starts loading its screenshot and
// folder pictures so they're in the browser's cache when it opens
function prefetch(url) {
  if (pages.has(url)) return pages.get(url);

  const page = fetch(url, { credentials: "same-origin" })
    .then((response) => {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.text();
    })
    .then((html) => {
      const showcase = parse(html).showcase;
      if (!showcase) throw new Error("No template on " + url);
      showcase
        .querySelectorAll(".template-preview img, .template-folder img")
        .forEach((img) => {
          const picture = new Image();
          picture.decoding = "async";
          picture.src = img.src;
        });
      return html;
    });

  // A failed fetch is tried again next time
  page.catch(() => pages.delete(url));
  pages.set(url, page);
  return page;
}

function parse(html) {
  const page = new DOMParser().parseFromString(html, "text/html");
  return {
    showcase: page.querySelector(".template-showcase"),
    // The cards of similar templates under it, as on the page
    similar: page.querySelector(".template-similar"),
    title: page.title,
  };
}

// The cards on the page, in order, once each: hidden ones (a search's
// misses) are left out
function listCards() {
  const seen = new Set();
  return Array.from(document.querySelectorAll(CARD)).filter((card) => {
    if (seen.has(card.href) || !card.getClientRects().length) return false;
    seen.add(card.href);
    return true;
  });
}

function cardName(card) {
  const caption = card && card.querySelector(".home-template-caption span");
  return caption ? caption.textContent.trim() : "";
}

function cardFor(url) {
  return cards.find((card) => card.href === url);
}

// Points the arrows at the cards either side of this template's, round
// the list
function contextualArrows(showcase, url) {
  const i = cards.findIndex((card) => card.href === url);
  if (i === -1 || cards.length < 2) return;

  const arrows = showcase.querySelectorAll(
    ".template-page-nav .home-carousel-arrow:not(.template-page-close)"
  );
  if (arrows.length !== 2) return;

  [-1, 1].forEach((step, n) => {
    const card = cards[(i + step + cards.length) % cards.length];
    const name = cardName(card);
    arrows[n].href = card.href;
    arrows[n].setAttribute(
      "aria-label",
      (step < 0 ? "Previous template" : "Next template") +
        (name ? ", " + name : "")
    );
  });
}

// The arrows' and x's icons, as templates/template.html draws them
const ICONS = [
  "M9.78 12.78a.75.75 0 0 1-1.06 0L4.47 8.53a.75.75 0 0 1 0-1.06l4.25-4.25a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042L6.06 8l3.72 3.72a.75.75 0 0 1 0 1.06Z",
  "M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z",
  "M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z",
];

function icon(path) {
  return (
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="' +
    path +
    '"/></svg>'
  );
}

// The page's shape while it loads: the arrows and x (copied from the page
// open now, or else from the opener's list), the screenshot's and folder's
// grey cards, and the template's name from its card
function placeholder(url) {
  const showcase = document.createElement("div");
  showcase.className = "template-showcase is-placeholder";

  const current = dialog && dialog.querySelector(".template-page-nav");
  const nav = current ? current.cloneNode(true) : document.createElement("nav");
  if (!current) {
    nav.className = "template-page-nav";
    nav.setAttribute("aria-label", "Templates");
    ["Previous template", "Next template"].forEach((label, i) => {
      const arrow = document.createElement("a");
      arrow.className = "home-carousel-arrow";
      arrow.setAttribute("aria-label", label);
      arrow.innerHTML = icon(ICONS[i]);
      nav.appendChild(arrow);
    });
    const close = document.createElement("a");
    close.className = "home-carousel-arrow template-page-close";
    close.href = "/templates";
    close.setAttribute("aria-label", "Back to templates");
    close.innerHTML = icon(ICONS[2]);
    nav.appendChild(close);
  }

  const preview = document.createElement("section");
  preview.className = "template-preview";
  const screenshot = document.createElement("div");
  screenshot.className = "template-preview-link";
  preview.appendChild(screenshot);
  showcase.appendChild(preview);

  // The right column as the page has it: the arrows and x over the details
  const column = document.createElement("div");
  column.className = "template-sidebar";
  const sidebar = document.createElement("section");
  sidebar.className = "template-folder-wrapper";
  const heading = document.createElement("h1");
  heading.className = "template-page-title";
  heading.textContent = cardName(cardFor(url)) + " ";
  const kind = document.createElement("span");
  kind.className = "template-page-kind";
  kind.textContent = "template";
  heading.appendChild(kind);
  const actions = document.createElement("div");
  actions.className = "template-page-actions template-page-actions-placeholder";
  sidebar.append(heading, actions);
  column.append(nav, sidebar);
  showcase.appendChild(column);

  contextualArrows(showcase, url);
  return showcase;
}

// Each of the screenshot and the folder is hidden (.is-loading) until
// every one of its pictures has loaded, then fades in. Pictures already in
// the cache show at once. The folder's pictures are lazy on the page, so
// they're asked for now, below the fold or not
function fadeInWhenLoaded(showcase) {
  [".template-preview", ".template-folder"].forEach((selector) => {
    const part = showcase.querySelector(selector);
    if (!part) return;

    const pictures = Array.from(part.querySelectorAll("img"));
    pictures.forEach((img) => {
      img.loading = "eager";
      // Already loaded, it shows at once rather than fading again
      // (css/fade.css; partials/head.html marks the rest as they load)
      if (img.complete && img.hasAttribute("data-fade"))
        img.classList.add("is-loaded", "is-instant");
    });

    const pending = pictures.filter((img) => !img.complete);
    if (!pending.length) return;

    part.classList.add("is-loading");

    const loaded = pending.map(
      (img) =>
        new Promise((resolve) => {
          img.addEventListener("load", resolve, { once: true });
          img.addEventListener("error", resolve, { once: true });
        })
    );
    const timeout = new Promise((resolve) =>
      setTimeout(resolve, PICTURES_TIMEOUT)
    );

    Promise.race([Promise.all(loaded), timeout]).then(() => {
      part.classList.remove("is-loading");
    });
  });
}

function ensureDialog() {
  if (dialog) return;
  dialog = document.createElement("dialog");
  dialog.className = "template-modal";
  dialog.addEventListener("click", onDialogClick);
  dialog.addEventListener("keydown", onDialogKey);
  dialog.addEventListener("cancel", (event) => {
    // Escape in the example folder's dialog (js/template-folder.js)
    // closes only that one
    if (event.target !== dialog) return;
    event.preventDefault();
    history.back();
  });
  document.body.appendChild(dialog);
}

function show(showcase, label, similar) {
  ensureDialog();
  dialog.replaceChildren(...[showcase, similar].filter(Boolean));
  dialog.setAttribute("aria-label", label);

  if (!dialog.open) {
    document.documentElement.classList.add("has-template-modal");
    dialog.showModal();
  }
}

// Which of the arrows and x has focus (0, 1 or 2), so it can keep it when
// the page under it is replaced; the x by default
function focusedControl() {
  if (!dialog) return 2;
  const controls = Array.from(dialog.querySelectorAll(".template-page-nav a"));
  const i = controls.indexOf(document.activeElement);
  return i === -1 ? 2 : i;
}

function refocus(i) {
  const controls = dialog.querySelectorAll(".template-page-nav a");
  const control = controls[i] || dialog.querySelector(".template-page-close");
  if (control) control.focus({ preventScroll: true });
}

// Opens the template at url: the placeholder at once (with the address
// changed), then the page when it has arrived
async function load(url, mode) {
  const ticket = ++loading;
  const name = cardName(cardFor(url));
  const focused = focusedControl();

  if (mode === "push") history.pushState({ templateModal: true }, "", url);
  if (mode === "replace")
    history.replaceState({ templateModal: true }, "", url);
  if (name) document.title = name + " - Blot";

  show(placeholder(url), name ? name + " template" : "Template");
  dialog.scrollTop = 0;
  refocus(focused);

  let showcase, similar, title;
  try {
    ({ showcase, similar, title } = parse(await prefetch(url)));
    if (!showcase) throw new Error("No template on " + url);
  } catch (err) {
    window.location.replace(url);
    return;
  }

  // Closed, or another template asked for, while this one loaded
  if (ticket !== loading || !dialog) return;

  contextualArrows(showcase, url);

  const stillFocused = focusedControl();
  const heading = showcase.querySelector("h1");
  show(
    document.adoptNode(showcase),
    heading ? heading.textContent.trim() : title,
    similar && document.adoptNode(similar)
  );
  // Only once in this document do pictures say whether they've loaded:
  // in the parsed page every one says it has
  fadeInWhenLoaded(dialog.querySelector(".template-showcase"));
  customise(dialog.querySelector(".template-showcase"));
  if (title) document.title = title;
  refocus(stillFocused);
}

function close() {
  loading++;
  if (!dialog) return;
  dialog.close();
  dialog.remove();
  dialog = null;
  document.documentElement.classList.remove("has-template-modal");
  document.title = openerTitle;
  if (opener && opener.isConnected) opener.focus({ preventScroll: true });
}

function plainClick(event) {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

function onDialogClick(event) {
  if (!plainClick(event)) return;
  const link = event.target.closest("a");
  if (!link) return;

  if (link.classList.contains("template-page-close")) {
    event.preventDefault();
    history.back();
    return;
  }

  if (link.closest(".template-page-nav")) {
    event.preventDefault();
    if (link.href) load(link.href, "replace");
  }
}

// The left and right arrow keys step to the previous and next template,
// as the arrows do, and Escape closes the modal, wherever focus is in it.
// A radio button keeps its arrows (they move between the colours or
// fonts), a field its keys, and the example folder's dialog its Escape
function onDialogKey(event) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey)
    return;
  if (event.target.closest("dialog") !== dialog) return;

  if (event.key === "Escape") {
    event.preventDefault();
    history.back();
    return;
  }

  const step = { ArrowLeft: 0, ArrowRight: 1 }[event.key];
  if (step === undefined) return;
  if (event.target.closest("input, textarea, select, [contenteditable]"))
    return;

  const arrow = dialog.querySelectorAll(
    ".template-page-nav a:not(.template-page-close)"
  )[step];
  if (!arrow || !arrow.href) return;
  event.preventDefault();
  load(arrow.href, "replace");
}

function onIntent(event) {
  const card = event.target.closest && event.target.closest(CARD);
  if (card) prefetch(card.href).catch(() => {});
}

// A template's own page, visited directly, has its colours and fonts too
if (typeof window.fetch === "function") {
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", () => customise(document));
  else customise(document);
}

if (supported()) {
  document.addEventListener("mouseover", onIntent);
  document.addEventListener("focusin", onIntent);
  document.addEventListener("touchstart", onIntent, { passive: true });

  // The arrows' neighbours, once a template is open
  document.addEventListener("mouseover", (event) => {
    const arrow =
      dialog &&
      event.target.closest &&
      event.target.closest(".template-modal .template-page-nav a");
    if (arrow && arrow.href && !arrow.classList.contains("template-page-close"))
      prefetch(arrow.href).catch(() => {});
  });

  document.addEventListener("click", (event) => {
    if (!plainClick(event)) return;
    const card = event.target.closest(CARD);
    // A drag through the homepage's carousel isn't a click on a card
    if (!card || card.closest(".is-dragging")) return;

    // A similar template's card in the modal opens it in place, the
    // address replaced, so closing still returns to the list
    if (dialog && dialog.contains(card)) {
      event.preventDefault();
      load(card.href, "replace");
      return;
    }

    event.preventDefault();
    opener = card;
    openerTitle = document.title;
    cards = listCards();
    load(card.href, "push");
  });

  window.addEventListener("popstate", (event) => {
    const modal = event.state && event.state.templateModal;
    if (!modal && dialog) close();
    // Forward again to a template opened here
    else if (modal && !dialog && opener) load(window.location.href);
  });
}
