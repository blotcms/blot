const debug = require("debug")("blot:build:prepare:teaser");
// Some of these characters are different, though they look the same...
// Lines 5 - 24 should be removed, if I work out how to consolidate
// escaped chars?
// I should probably just escape the contents of each text node automatically?
// Then it's important that code and pre and other is ignored...
const invisible = ["h1", "h2", "h3", "h4", "h5", "h6", "script", "style"];
const cheerio = require("cheerio");

const breakPoints = [
  "<< more >>",
  "{{more}}",
  "<<more>>",
  "<!-- more -->",
  "<!- more ->",
  "<!— more —>",
];
const charMap = {
  "<": "&lt;",
  ">": "&gt;",
  "-": "&#x2014;",
};

for (const x in breakPoints) {
  let newBP = breakPoints[x];

  for (const y in charMap) {
    if (newBP.indexOf(y) > -1) {
      newBP = newBP.split(y).join(charMap[y]);
      if (newBP !== breakPoints[x]) breakPoints.push(newBP);
    }
  }
}

function removeNextSiblings(node, $) {
  if (!node) return;

  // Remove this node's siblings...
  let nextSibling = node.next;

  while (nextSibling) {
    $(nextSibling).remove();
    nextSibling = nextSibling.next;
  }

  // Back up...
  $(node).nextAll().remove();
}

function makeTeaser(html) {
  debug("loading HTML");

  const $ = cheerio.load(
    html,
    {
      decodeEntities: false,
    },
    false
  );

  debug("loaded HTML");

  // Cache the html passed
  // so we can chech if
  // there is stuff after the teaser
  debug("caching HTML");
  const _html = $.html();
  debug("cached HTML");

  const root = $.root();

  // Flag to use so we can determine
  // whether to create a teaser automatically
  // as opposed to a breakpoint inserterd by the user
  let foundABreakPoint;

  debug("looking for breakpoints...");

  // Every breakpoint contains "more" (see breakPoints), so without it there
  // is nothing to find and the teaser is made automatically
  if (/more/i.test(html)) look(root[0].children, false);

  // Walks down the tree in document order to the first breakpoint, skipping
  // whatever is inside code, head, pre, script and style. ignored says
  // whether nodes (siblings, so they share their ancestors) are inside one.
  // Stops once a breakpoint is found: nothing after it can change the teaser.
  function look(nodes, ignored) {
    if (ignored) return;

    // A copy: finding the breakpoint removes the nodes after it
    nodes = nodes.slice();

    for (let i = 0; i < nodes.length && !foundABreakPoint; i++) {
      const node = nodes[i];

      // This node is itself the breakpoint
      // or contains a breakPoint in its text content
      if (isBreakPoint(node) || containsBreakPoint(node)) {
        debug("found a breakpoint!");

        foundABreakPoint = true;

        // We cache the next node
        // and the parent node of the breakpoint
        // so we can use them after removing
        // the breakpoint node itself
        const next = node.next;
        let parent = node.parent;

        // We remove the breakpoint, calculate
        // the new HTML then proceed to strip the rest
        // of the HTML after the breakpoint
        if (containsBreakPoint(node)) {
          node.data = stripOtherText(node)[0];
        }

        if (isBreakPoint(node)) {
          $(node).remove();
        }

        // Now we remove the breakpoint node's next siblings
        removeNextSiblings(next, $);
        $(next).remove();

        // Finally we remove the next siblings of each of the
        // breakpoint node's parents. This ensures that all
        // content 'after' the breakpoint is stripped.
        while (parent) {
          removeNextSiblings(parent, $);
          parent = parent.parent;
        }

        // We didn't find a breakpoint yet so recurse down each child...
      } else if (node.children && node.children.length) {
        debug("going deeper");
        look(node.children, isInvisibleToMarker(node));
      }
    }
  }

  // Since we didn't find a manual breakpoint
  // we need to do things automatically
  if (!foundABreakPoint) {
    debug("did not find a breakpoint!");

    const MAXCHILDREN = 3;
    let index = 0;

    // Remove everything after the third node
    // remember i is zero indexed...
    root.contents().each(function () {
      if (index > MAXCHILDREN) return $(this).remove();

      if (invisible.indexOf(this.name) > -1) return;

      index++;
    });
  }

  const teaserHTML = $.html();

  if (teaserHTML.trim() === _html) {
    return false;
  }

  return teaserHTML;
}

function isBreakPoint(node) {
  let content;

  if (node.children && node.children[0] && node.children[0].data) {
    content = node.children[0].data.trim().toLowerCase();

    if (breakPoints.indexOf(content) > -1) return true;
  }

  if (node.data === undefined) return false;

  content = node.data.trim().toLowerCase();

  // Comment NODES
  // <!-- more --> and <!-- MORE --> etc...
  if (node.type === "comment" && content === "more") return true;

  // Text node soley contains breakpoint string
  // the breakpoint node needs to be this node's parent
  // (i.e. the node which contains this text)
  if (node.type === "text" && breakPoints.indexOf(content) > -1) return true;
}

function containsBreakPoint(node) {
  if (node.data === undefined || node.type !== "text") return false;

  const content = node.data.trim().toLowerCase();

  // Text node contains breakpoint string
  // as well as other text
  for (const i in breakPoints)
    if (content.indexOf(breakPoints[i]) > -1) return true;
}

function stripOtherText(node) {
  const content = node.data.trim().toLowerCase();
  const data = node.data;
  let dataWithoutBreakPoint;
  let dataStripped;

  for (const x in breakPoints) {
    if (content.indexOf(breakPoints[x]) > -1) {
      const i = content.indexOf(breakPoints[x]);

      dataStripped = data.slice(0, i);
      dataWithoutBreakPoint =
        data.slice(0, i) + data.slice(i + breakPoints[x].length);

      return [dataStripped, dataWithoutBreakPoint];
    }
  }
}

// Returns the HTML with the first breakpoint marker removed and all
// content kept. Called after the teaser is calculated so the marker
// does not leak into the rendered entry.
const markerPatterns = breakPoints.map(function (marker) {
  return new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
});

const invisibleToMarker = ["code", "head", "pre", "script", "style"];

// The content of these elements never holds a breakpoint
function isInvisibleToMarker(node) {
  return (
    (node.type === "tag" || node.type === "script" || node.type === "style") &&
    invisibleToMarker.indexOf(node.name) > -1
  );
}

function stripBreakPoint(html) {
  // Cheap precheck: every marker contains "more"
  if (!html || !/more/i.test(html)) return html;

  const $ = cheerio.load(html, { decodeEntities: false }, false);
  let found = false;

  function earliestMarker(text) {
    let best = null;

    // Search the original string: lowercasing can change its length
    markerPatterns.forEach(function (pattern) {
      const m = pattern.exec(text);
      if (
        m &&
        (!best ||
          m.index < best.index ||
          (m.index === best.index && m[0].length > best.length))
      )
        best = { index: m.index, length: m[0].length };
    });

    return best;
  }

  function walk(nodes) {
    nodes.each(function (i, node) {
      if (found) return false;

      if (node.type === "comment") {
        if (node.data.trim().toLowerCase() === "more") {
          found = true;
          $(node).remove();
        }
      } else if (node.type === "text") {
        const marker = earliestMarker(node.data);
        if (!marker) return;

        found = true;
        node.data =
          node.data.slice(0, marker.index) +
          node.data.slice(marker.index + marker.length);

        // The marker was the only content of its element (e.g. <p>{{more}}</p>)
        const parent = node.parent;
        if (
          !node.data.trim() &&
          parent &&
          parent.type === "tag" &&
          parent.children.length === 1
        )
          $(parent).remove();
      } else if (
        node.type === "tag" &&
        invisibleToMarker.indexOf(node.name) === -1
      ) {
        walk($(node).contents());
      }
    });
  }

  walk($.root().contents());

  return found ? $.html() : html;
}

makeTeaser.stripBreakPoint = stripBreakPoint;

module.exports = makeTeaser;
