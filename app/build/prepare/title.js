const firstSentence = require("./firstSentence");
const titlify = require("./titlify");
const titlecase = require("../../helper/titlecase");

function tidy(str) {
  return str.split("  ").join(" ").trim();
}

// Preferred order of title nodes
const order = ["h4", "h3", "h2", "h1"];

// Don't look down more than three nodes
const MAX_DEPTH = 3;

function extractTitle($, path, options = {}) {
  let titleNode;
  let tag = "";
  let subtitle = null;
  let title;

  $.root().children().each(find);

  function find(i, node) {
    // We only look for a title in the first three top level nodes
    if (i >= MAX_DEPTH) return false;

    // Check if the tagName of the current
    // node beats our current best guess node,
    // which is stored as the variable titleNode.
    // Works by comparing their tag names...
    titleNode = best(titleNode, node);

    if (titleNode.name === "h1") return false;

    // We need to recurse down each child...
    $(node).children().each(find);
  }

  // We found a title tag
  if (titleNode && order.indexOf(titleNode.name) > -1) {
    title = tidy($(titleNode).text());

    if (titleNode.name === "h1") {
      // An h2 right after the title is its subtitle (see summary.js)
      const next = $(titleNode).next();
      if (next.is("h2")) subtitle = next[0];
      $(titleNode).remove();
      tag = $.html($(titleNode));
    }

    // Otherwise we look for a title in the path to the file
  } else if (titlify(path)) {
    title = titlify(path);

    // Or we look for a title in the first sentence
  } else if ($.root().children().first()) {
    title = tidy(firstSentence($.root().children().first().text()));

    // And if all else fails, we go with 'Untitled'
  } else {
    title = "Untitled";
  }

  const body = $.html();

  if (options.titlecase) {
    title = titlecase(title);
  }

  return {
    title,
    tag,
    body,
    subtitle,
  };
}

// An earlier h1 tag beats a later h1 tag
function best(firstNode, secondNode) {
  if (!firstNode || !firstNode.name) return secondNode;

  if (!secondNode || !secondNode.name) return firstNode;

  if (order.indexOf(secondNode.name) > order.indexOf(firstNode.name))
    return secondNode;

  return firstNode;
}

module.exports = extractTitle;
