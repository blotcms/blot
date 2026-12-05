// A template's page on the brochure (templates/template.html), in the
// modal over /templates (js/template-modal.js) or on its own, lets a
// visitor try the template's colours, as palettes (documentation/build/
// template-palettes.js), and its fonts, with the template editor's own font
// control (dashboard/template/controls/font.js). The first change replaces
// the screenshot with a spinner, then the template's demo site rendered
// with the choices (blog/middleware/demo-overrides.js), in an iframe of
// preview-of-<template>-on-<demo blog>.<host>. Each later change loads the
// demo again, behind the one shown, once the changes have paused. See a live demo opens the demo with the same choices.
//
// Its own bundle (template-customise.min.js and .css), which
// js/template-modal.js loads when a page with the controls is shown. The
// list of fonts is fetched once, from templates/customise-fonts.html
// (documentation/build/templates.js), rather than sent with every page.

const font = require("../dashboard/template/controls/font.js");
const {
  createFontPicker,
} = require("../dashboard/template/controls/font-picker.js");
const safeURL = require("./safe-url");

// How long changes must pause before the demo loads again
const DEBOUNCE = 300;

// The list of fonts names the CDN's origin as this, since it is fetched
// from the CDN rather than rendered for the host
const CDN_ORIGIN_TOKEN = "%%BLOT_CDN_ORIGIN%%";

let fontList = null;

function loadFontList(url) {
  if (!fontList) {
    url = safeURL(url);
    // scheme://host
    const origin = url.split("/").slice(0, 3).join("/");
    fontList = fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.text();
      })
      .then((html) => html.split(CDN_ORIGIN_TOKEN).join(origin));
    // A failed fetch is tried again by the next page
    fontList.catch(() => (fontList = null));
  }
  return fontList;
}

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

  customise.querySelectorAll("[data-font-picker-form]").forEach((form) => {
    const key = form.getAttribute("data-font-picker-key");
    const value = form.querySelector("[data-font-picker-value]");
    if (key && value && value.value) params[key] = value.value;
  });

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

function createPreview(showcase, customise) {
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
      const spinner = document.createElement("span");
      spinner.className = "template-preview-spinner";
      spinner.setAttribute("aria-hidden", "true");
      // In the box's corner, over the demo
      screen.appendChild(spinner);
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
    frame.classList.add("is-loading");

    // It fades in over the screenshot, or the demo shown before, which
    // goes once it is covered
    iframe.addEventListener("load", () => {
      if (iframe !== pending) return;
      pending = null;
      const previous = shown;
      shown = iframe;
      iframe.classList.add("is-loaded");
      frame.classList.remove("is-loading");
      if (previous) setTimeout(() => previous.remove(), FADE);
    });

    iframe.src = src;
    screen.appendChild(iframe);
  }

  // The first change shows the spinner at once; later ones wait for a pause
  return function changed() {
    if (!frame) return load();
    clearTimeout(timer);
    timer = setTimeout(load, DEBOUNCE);
  };
}

function setUp(customise) {
  if (customise.hasAttribute("data-customise-ready")) return;
  customise.setAttribute("data-customise-ready", "");

  const showcase = customise.closest(".template-showcase") || document;
  const changed = createPreview(showcase, customise);

  // Picking a palette loads the demo with it. The first, the template's
  // own colours, is picked to begin with, so nothing loads until another is
  const palettes = customise.querySelectorAll('input[name="template-palette"]');
  const card = (input) => input.closest(".template-palette");
  palettes.forEach((input) => {
    input.addEventListener("change", () => {
      palettes.forEach((other) =>
        card(other).classList.toggle("is-checked", other.checked)
      );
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

  if (!customise.querySelector("[data-font-picker-form]")) return;

  loadFontList(customise.getAttribute("data-fonts"))
    .then((html) => {
      if (!customise.isConnected) return;
      const template = document.createElement("template");
      template.innerHTML = html;
      const list = template.content.querySelector(
        "[data-template-font-picker]"
      );
      if (!list) return;
      customise.appendChild(list);
      font.init(customise, changed, createFontPicker(list, { fixed: true }));
    })
    .catch(() => {});
}

// Sets up the controls inside root (a template's page, or the document)
function init(root) {
  (root || document)
    .querySelectorAll("[data-template-customise]")
    .forEach(setUp);
}

window.blotTemplateCustomise = init;
init(document);
