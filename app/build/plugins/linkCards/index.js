const { loadMetadata } = require("./loader");
const { buildCardHTML, replaceWithCard, shouldTransform } = require("./dom");
const { MAX_CARDS_PER_ENTRY, FETCH_CONCURRENCY } = require("./constants");

async function render($, options = {}) {
  if (!options.blogID) return;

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
        const cardHTML = buildCardHTML(href, metadata, {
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
};
