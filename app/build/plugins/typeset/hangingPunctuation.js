// typeset's hangingPunctuation module (typeset 0.3.7, src/hangingPunctuation.js,
// MIT, by David Merfield), except that straight quotes (" and ') don't hang.
// The font styles size .pull-double and .pull-single to the curly quotes
// (see app/blog/static/fonts/build.js), and in some fonts a straight quote is
// much wider than the curly one (Computer Modern: 0.5em against 0.33em), so a
// straight quote left by turning "punctuation" off would hang too far. The
// diacritic map typeset declares is never used, so it isn't copied.
function pull(className, content) {
  return '<span class="pull-' + className + '">' + (content || "") + "</span>";
}

function push(className) {
  return '<span class="push-' + className + '"></span>';
}

const doubleWidth = [
  "“",
  "„",
  "”",
  "&ldquo;",
  "&OpenCurlyDoubleQuote;",
  "&#8220;",
  "&#x0201C;",
  "&rdquor;",
  "&rdquo;",
  "&CloseCurlyDoubleQuote;",
  "&#8221;",
  "&ldquor;",
  "&bdquo;",
  "&#8222;",
];

const singleWidth = ["&prime;", "&lsquo;", "&rsquo;", "‘", "’"];

module.exports = (text, node, $) => {
  if (text.length < 2) return text;

  const words = text.split(" ");

  for (const i in words) {
    for (const punctuation of singleWidth) {
      if (words[i].startsWith(punctuation)) {
        let insert = pull("single", punctuation);
        if (words[i - 1]) {
          words[i - 1] = words[i - 1] + push("single");
        } else if (hasAdjacentText($, node)) {
          insert = push("single") + insert;
        }
        words[i] = insert + words[i].slice(punctuation.length);
      }
    }

    for (const punctuation of doubleWidth) {
      if (words[i].startsWith(punctuation)) {
        let insert = pull("double", punctuation);
        if (words[i - 1]) {
          words[i - 1] = words[i - 1] + push("double");
        } else if (hasAdjacentText($, node)) {
          insert = push("double") + insert;
        }
        words[i] = insert + words[i].slice(punctuation.length);
      }
    }
  }

  return words.join(" ");
};

function hasAdjacentText($, node) {
  if (node.prev && node.prev.children && node.prev.children.length) {
    const lastChild = node.prev.children.slice(-1)[0];
    if (lastChild && lastChild.type === "text") {
      return true;
    }
  }

  if (!$(node).parent() || !$(node).parent().length) return false;

  const parentPrev = $(node).parent()[0].prev;

  if (parentPrev && parentPrev.type === "text" && parentPrev.data.trim()) {
    return true;
  }

  return false;
}
