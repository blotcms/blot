// A template's page on the brochure (templates/template.html), in the
// modal over /templates (js/template-modal.js) or on its own, lets a
// visitor try the template's colours and fonts with the template editor's
// own controls (dashboard/template/controls/color.js and font.js). The
// first change replaces the screenshot with a spinner, then the template's
// demo site rendered with the choices (blog/middleware/demo-overrides.js),
// in an iframe of preview-of-<template>-on-<demo blog>.<host>. Each later
// change loads the demo again, behind the one shown, once the changes have
// paused. See it live opens the demo with the same choices.
//
// Its own bundle (template-customise.min.js and .css), which
// js/template-modal.js loads when a page with the controls is shown. The
// list of fonts is fetched once, from templates/customise-fonts.html
// (documentation/build/templates.js), rather than sent with every page.

const color = require("../dashboard/template/controls/color.js");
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

// The choices as the demo's query: every colour and font of the template
function query(customise) {
  const params = {};

  customise.querySelectorAll("form.color-picker").forEach((form) => {
    const key = form.querySelector("input.name");
    const value = form.querySelector("input.value");
    if (key && value && key.value && value.value)
      params[key.value] = value.value;
  });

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

  // The colour picker's popup is drawn inside the controls: in the modal
  // <dialog>, nothing outside it can be clicked
  color.init(customise, changed, customise);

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
