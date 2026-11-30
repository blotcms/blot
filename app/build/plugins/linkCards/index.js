const { loadMetadata } = require("./loader");
const {
  buildCardHTML,
  replaceWithCard,
  shouldTransform,
  normalizeLayout,
} = require("./dom");
const {
  DEFAULT_LAYOUT,
  MAX_CARDS_PER_ENTRY,
  FETCH_CONCURRENCY,
} = require("./constants");

async function render($, options = {}) {
  if (!options.blogID) return;

  const layout = normalizeLayout(options.layout);
  const elements = [];

  $("a").each((_, el) => {
    if (elements.length >= MAX_CARDS_PER_ENTRY) return false;
    if (shouldTransform($, el, options)) elements.push(el);
  });

  let cursor = 0;

  const worker = async () => {
    while (cursor < elements.length) {
      const el = elements[cursor++];
      const href = $(el).attr("href");
      const target = $(el).attr("target");

      try {
        const metadata = await loadMetadata(href, options.blogID);
        if (!metadata) continue;
        const cardHTML = buildCardHTML(href, metadata, layout, {
          target,
          blogID: options.blogID,
        });
        replaceWithCard($, el, cardHTML);
      } catch (err) {
        // The link stays as it was
      }
    }
  };

  const workerCount = Math.min(FETCH_CONCURRENCY, elements.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
}

module.exports = {
  render,
  category: "links",
  isDefault: true,
  title: "Link cards",
  description: "Convert bare external links into rich link cards",
  options: {
    layout: DEFAULT_LAYOUT,
    layoutCompact: true,
    layoutLarge: false,
  },
};
