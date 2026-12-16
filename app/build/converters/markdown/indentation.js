// Pandoc is very strict and treats indents inside
// HTML blocks as code blocks. This is correct but
// bad user experience. For instance this:
//
// <table>
//     <td>[Hey!](/goo)</td>
// </table>
//
// Becomes:
//
// <table>
// <pre><code><td>[Hey!](/goo)</td></code></pre>
// </table>
//
// This is obviously not desirable. But we want to
// mix HTML and Markdown in the same file. So I wrote
// a little script to collapse the indentation
// for the contents of an HTML tag. This preserves
// indentation in text! More discussion of this issue:
// https://github.com/jgm/pandoc/issues/1841

// This function will not remove the indents for pre
// formatted text <pre> since pandoc will leave those.
const cheerio = require("cheerio");
const $ = cheerio.load("", null, false);

function indentation(text) {
  // Ensure the text contains the ingredients
  // needed for a complete HTML tag! (<,>,/)
  if (!/<|>|\//.test(text)) return text;

  const before = text;
  const lines = text.split("\n");
  const totalLines = lines.length;

  // Tag names already known to have no closing tag from some line onwards.
  // The closing-tag search below always runs to the end of the text, so
  // once it fails for a name it fails for every later line too. Without
  // this, many unclosed tags (<img>, <br>, <p>...) make the pass quadratic.
  const unclosed = {};

  for (let i = 0; i < totalLines; i++) {
    const line = lines[i];
    let closingIndex = null;
    const name = firstTag(line);

    if (leadingWhitespace(line)) continue;

    if (hasPreTag(line)) {
      for (let l = i + 1; l < totalLines; l++) {
        if (hasPreTag(lines[l])) {
          i = l;
          break;
        }
      }

      continue;
    }

    if (!name || unclosed[name] === true) continue;

    for (let x = i; x < totalLines; x++) {
      if (hasClosingTag(lines[x], name)) {
        closingIndex = x;
        break;
      }
    }

    if (closingIndex === null) {
      unclosed[name] = true;
      continue;
    }

    trimRange(lines, i, closingIndex);

    i = closingIndex; // -1 ? what if the next opens on this line...
  }

  text = lines.join("\n");

  return onlyWhitespaceChanged(before, text) ? text : before;
}

// Removes the leading whitespace from lines[start] to lines[end], except
// inside code: fenced code blocks and <pre> elements keep their indentation,
// since it is part of the code (a Python block inside <details>, say).
function trimRange(lines, start, end) {
  let fence = null;
  let inPre = false;

  for (let y = start; y <= end; y++) {
    const line = lines[y];

    if (fence) {
      lines[y] = removeIndent(line, fence.indent);
      if (closesFence(line, fence)) fence = null;
      continue;
    }

    if (inPre) {
      if (PRE_CLOSE.test(line)) inPre = false;
      continue;
    }

    const opened = opensFence(line);

    if (opened) {
      fence = opened;
      lines[y] = trimLeading(line);
      continue;
    }

    lines[y] = trimLeading(line);

    if (opensPre(line)) inPre = true;
  }
}

// A fence is three or more backticks or tildes. Like CommonMark, the
// indentation before the opening fence is removed from the lines inside it,
// so the code keeps its indentation relative to the fence.
const FENCE = /^([ \t]*)(`{3,}|~{3,})/;

function opensFence(line) {
  const m = FENCE.exec(line);
  if (!m) return null;
  return { indent: m[1].length, char: m[2][0], length: m[2].length };
}

function closesFence(line, fence) {
  const m = FENCE.exec(line);
  return (
    !!m &&
    m[2][0] === fence.char &&
    m[2].length >= fence.length &&
    line.slice(m[0].length).trim() === ""
  );
}

function removeIndent(line, indent) {
  let n = 0;
  while (n < indent && (line[n] === " " || line[n] === "\t")) n++;
  return line.slice(n);
}

const PRE_OPEN = /<pre[\s>]/gi;
const PRE_CLOSE = /<\/pre\s*>/i;

// True when the line opens a <pre> element that is still open at its end
function opensPre(line) {
  let lastOpen = -1;
  let m;

  PRE_OPEN.lastIndex = 0;
  while ((m = PRE_OPEN.exec(line))) lastOpen = m.index;

  if (lastOpen === -1) return false;

  return !PRE_CLOSE.test(line.slice(lastOpen));
}

// The pass may only remove whitespace
function onlyWhitespaceChanged(before, after) {
  return before.replace(/\s/g, "") === after.replace(/\s/g, "");
}

function hasPreTag(line) {
  return line.indexOf("```") > -1;
}

function hasClosingTag(line, name) {
  return line.indexOf("</" + name + ">") > -1;
}

// Tag names for which cheerio's fragment parser is known to return an
// element of exactly that (lowercase) name for a string starting with the
// tag. Anything else (html/head/body/td/tr/image/custom elements...) is
// handled by the parser, since it can drop or rename those.
const SIMPLE = new Set(
  (
    "div p span a img br hr ul ol li pre blockquote section article " +
    "aside nav header footer figure figcaption em strong b i u code h1 h2 " +
    "h3 h4 h5 h6 form iframe video audio button label small sup sub"
  ).split(" ")
);
const SIMPLE_TAG = /^<([a-zA-Z][a-zA-Z0-9]*)[\s/>]/;

function firstTag(str) {
  str = str.trim();
  if (str[0] !== "<" || !(str.indexOf(">") > 0)) return false;

  // Parsing every tag line with cheerio is the dominant cost of this pass
  const m = SIMPLE_TAG.exec(str);
  if (m) {
    const simple = m[1].toLowerCase();
    if (SIMPLE.has(simple)) return simple;
  }

  return $(str)[0].name;
}

function leadingWhitespace(str) {
  return /^\s/.test(str);
}

function trimLeading(str) {
  return str.slice(str.indexOf(str.trim()));
}

module.exports = indentation;
