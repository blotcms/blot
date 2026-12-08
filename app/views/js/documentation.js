require("./relativeDate.js");
require("./truncate.js");
require("./instant.page.js");
// Tagify (55 KB) was removed: bundled here, its UMD wrapper exported it
// rather than setting window.Tagify, so questions-edit.js never used it
require("./examples.js");
require("./home-video.js");
require("./home-folders.js");
require("./home-folder-carousel.js");
require("./templates.js");
require("./template-thumbs.js");
require("./questions-ask.js");
require("./questions-textarea.js");
require("./questions-edit.js");
require("./watch.js");
require("./details-dismiss.js");
require("./details-hash.js");
require("./account-confirm-payment.js");
require("./public-menu.js");
require("./relative-dates.js");
require("./discover.js");
require("./people-pick.js");
require("./uptime-calendar.js");
require("./font-list.js");
require("./template-modal.js");
require("./template-folder.js");
require("./sign-up-modal.js");
require("./sign-up-step.js");

require("../../build/plugins/callouts/public.js");

// must come before copy-buttons.js so that the copy buttons are generated
require("./multi-lingual-code.js");

require("./copy-buttons.js");
require("./code-copy-buttons.js");

const tocbot = require("tocbot");

// Table of contents – init when #toc is present (e.g. {{#show-toc}} in layout)
function initToc() {
  const tocEl = document.getElementById("toc");
  const contentEl = document.querySelector(".js-toc-content");
  if (!tocEl || !contentEl) return;

  // Ensure headings have ids so tocbot can link to them
  function ensureHeadingIds(container) {
    const headings = container.querySelectorAll("h2, h3, h4");
    const used = new Set();
    function slug(text) {
      let s = text
        .trim()
        .toLowerCase()
        .replace(/[^\w\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
      if (!s) s = "section";
      let base = s;
      let i = 0;
      while (used.has(base)) base = s + "-" + ++i;
      used.add(base);
      return base;
    }
    headings.forEach(function (h) {
      if (!h.id) h.id = slug(h.textContent);
    });
  }

  ensureHeadingIds(contentEl);
  tocbot.init({
    tocSelector: "#toc",
    contentSelector: ".js-toc-content",
    headingSelector: "h2, h3, h4",
    scrollSmooth: true,
    scrollSmoothOffset: 24,
    // Every heading shown, none folding open and shut as the page scrolls
    collapseDepth: 6,
  });

  const wrapper = document.getElementById("toc-wrapper");
  if (wrapper && !tocEl.textContent.trim()) wrapper.style.display = "none";
}
initToc();
