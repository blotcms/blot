// A template's page on the brochure (templates/template.html), in the
// modal over /templates (js/template-modal.js) or on its own, lets a
// visitor try the template's colours, as palettes (documentation/build/
// template-palettes.js), and its fonts, from a short list, paired when it has more than
// one font setting (documentation/build/template-fonts.js). A change loads
// the template's demo site rendered with the choices (blog/middleware/
// demo-overrides.js), in an iframe of preview-of-<template>-on-<demo blog>.
// <host>, behind the screenshot or the demo shown; later ones once the
// changes have paused. While it loads, the card picked is faded with a
// spinner over its right side; once the demo shows, it is marked picked.
// See a live preview opens the demo with the same choices.
//
// Its own bundle (template-customise.min.js), which js/template-modal.js
// loads when a page with the controls is shown.

const safeURL = require("./safe-url");

// How long changes must pause before the demo loads again
const DEBOUNCE = 300;

// The choices as the demo's query: the chosen palette's colours and every
// font of the template
function query(customise) {
  const params = {};

  const palette = customise.querySelector(
    'input[name="template-palette"]:checked'
  );
  if (palette) {
    try {
      Object.assign(params, JSON.parse(palette.getAttribute("data-colors")));
    } catch (e) {
      // A palette that can't be read leaves the template's own colours
    }
  }

  const font = customise.querySelector('input[name="template-font"]:checked');
  if (font) {
    try {
      Object.assign(params, JSON.parse(font.getAttribute("data-fonts")));
    } catch (e) {
      // A choice that can't be read leaves the template's own fonts
    }
  }

  return params;
}

// The demo is laid out at the width the screenshots are taken at
// (templates/screenshots.js) and scaled down to the screenshot's box
// (css/blot.css, .template-preview-screen), so it looks like the screenshot
const DEMO_WIDTH = 1280;

// The time the demo takes to fade in (css/blot.css, .template-preview-iframe)
const FADE = 300;

function fitToScreen(screen) {
  const fit = () => {
    if (!screen.clientWidth) return;
    screen.style.setProperty(
      "--template-preview-scale",
      String(screen.clientWidth / DEMO_WIDTH)
    );
  };
  fit();
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(fit).observe(screen);
  } else {
    const onResize = () => {
      if (!screen.isConnected)
        return window.removeEventListener("resize", onResize);
      fit();
    };
    window.addEventListener("resize", onResize);
  }
}

// onLoaded runs each time a demo has loaded and shows
function createPreview(showcase, customise, onLoaded) {
  const origin = customise.getAttribute("data-preview-origin");
  const section = showcase.querySelector(".template-preview");
  const link = section && section.querySelector(".template-preview-link");
  const live = showcase.querySelector(
    ".template-page-actions a.template-button"
  );

  let frame = null;
  let screen = null;
  let shown = null;
  let pending = null;
  let timer = null;

  function load() {
    timer = null;
    if (!section || !origin) return;

    const src = safeURL(origin + "/", query(customise));
    if (live) live.href = src;
    if (link) link.href = src;

    if (!frame) {
      frame = document.createElement("div");
      frame.className = "template-preview-frame";
      screen = document.createElement("div");
      screen.className = "template-preview-screen";
      frame.appendChild(screen);
      section.classList.add("is-customised");
      section.appendChild(frame);
      fitToScreen(screen);
    }

    if (pending) pending.remove();

    const iframe = document.createElement("iframe");
    iframe.className = "template-preview-iframe";
    iframe.title = "The template's demo with your colors and fonts";
    // A picture of the demo, as the screenshot it covers is: it can't be
    // clicked (css/blot.css), focused, scrolled or heard by screen readers,
    // which hear the link around it. Its scripts run, as they did for the
    // screenshot, but it can't navigate this page.
    iframe.setAttribute("scrolling", "no");
    iframe.setAttribute("tabindex", "-1");
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
    pending = iframe;

    // It fades in over the screenshot, or the demo shown before, which
    // goes once it is covered
    iframe.addEventListener("load", () => {
      if (iframe !== pending) return;
      pending = null;
      const previous = shown;
      shown = iframe;
      iframe.classList.add("is-loaded");
      onLoaded();
      if (previous) setTimeout(() => previous.remove(), FADE);
    });

    iframe.src = src;
    screen.appendChild(iframe);
  }

  // The first change loads at once; later ones wait for a pause
  return function changed() {
    if (!frame) return load();
    clearTimeout(timer);
    timer = setTimeout(load, DEBOUNCE);
  };
}

function setUp(customise) {
  if (customise.hasAttribute("data-customise-ready")) return;
  customise.setAttribute("data-customise-ready", "");

  const choices = customise.querySelectorAll(".template-choice input");
  const card = (input) => input.closest(".template-choice");

  // Once the demo shows the choices, the cards picked are marked so and
  // the ones waiting for it are no longer faded
  const showChoices = () =>
    choices.forEach((input) => {
      const each = card(input);
      each.classList.remove("is-loading");
      each.classList.toggle("is-checked", input.checked);
    });

  const showcase = customise.closest(".template-showcase") || document;
  const changed = createPreview(showcase, customise, showChoices);

  // Picking a palette or a font loads the demo with it. The first of each,
  // the template's own, is picked to begin with, so nothing loads until
  // another is
  choices.forEach((input) => {
    input.addEventListener("change", () => {
      customise
        .querySelectorAll('input[name="' + input.name + '"]')
        .forEach((other) => card(other).classList.remove("is-loading"));
      card(input).classList.add("is-loading");
      changed();
    });
    // The focus ring only for the keyboard, as :focus-visible would show it
    input.addEventListener("focus", () => {
      let visible = true;
      try {
        visible = input.matches(":focus-visible");
      } catch (e) {
        // A browser without :focus-visible shows it always
      }
      card(input).classList.toggle("is-focused", visible);
    });
    input.addEventListener("blur", () =>
      card(input).classList.remove("is-focused")
    );
  });
}

// Sets up the controls inside root (a template's page, or the document)
function init(root) {
  (root || document)
    .querySelectorAll("[data-template-customise]")
    .forEach(setUp);
}

window.blotTemplateCustomise = init;
init(document);
