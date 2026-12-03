// A template's page (templates/template.html) opens over the list of
// templates it was picked from, as a modal: the address changes to the
// template's, and closing it (the x, Escape or the browser's back button)
// goes back to the list as it was left. The arrows step through the cards
// of the list it was opened from (a category's list keeps to that
// category) and replace the address rather than adding to the history, so
// closing still returns to the list. Visited directly, the page is the
// plain page: its arrows follow every template and the x leads to
// /templates.

const CARD = "a.home-template";

let dialog = null;
let opener = null;
let openerTitle = "";
let cards = [];
let loading = 0;

function supported() {
  return (
    typeof HTMLDialogElement === "function" &&
    typeof DOMParser === "function" &&
    typeof window.fetch === "function" &&
    typeof history.pushState === "function"
  );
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
  const caption = card.querySelector(".home-template-caption span");
  return caption ? caption.textContent.trim() : "";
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

async function load(url, mode) {
  const ticket = ++loading;
  let showcase, title;

  try {
    const response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const page = new DOMParser().parseFromString(
      await response.text(),
      "text/html"
    );
    showcase = page.querySelector(".template-showcase");
    title = page.title;
    if (!showcase) throw new Error("No template on " + url);
  } catch (err) {
    window.location.href = url;
    return;
  }

  // Another template was asked for while this one loaded
  if (ticket !== loading) return;

  contextualArrows(showcase, url);

  if (!dialog) {
    dialog = document.createElement("dialog");
    dialog.className = "template-modal";
    dialog.addEventListener("click", onDialogClick);
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      history.back();
    });
    document.body.appendChild(dialog);
  }

  dialog.replaceChildren(document.adoptNode(showcase));
  const heading = showcase.querySelector("h1");
  dialog.setAttribute(
    "aria-label",
    heading ? heading.textContent.trim() : title
  );

  if (mode === "push") history.pushState({ templateModal: true }, "", url);
  if (mode === "replace")
    history.replaceState({ templateModal: true }, "", url);
  if (title) document.title = title;

  if (!dialog.open) {
    document.documentElement.classList.add("has-template-modal");
    dialog.showModal();
  }
  dialog.scrollTop = 0;

  const close = dialog.querySelector(".template-page-close");
  if (close) close.focus({ preventScroll: true });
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
    load(link.href, "replace");
  }
}

if (supported()) {
  document.addEventListener("click", (event) => {
    if (!plainClick(event)) return;
    const card = event.target.closest(CARD);
    // A drag through the homepage's carousel isn't a click on a card
    if (!card || card.closest(".is-dragging")) return;
    if (dialog && dialog.contains(card)) return;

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
